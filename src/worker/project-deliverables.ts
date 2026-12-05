import { Hono } from "hono";

function parseEvidence(value: unknown) {
  const reference = typeof value === "string" ? value.trim() : "";
  return reference.length > 0 && reference.length <= 1000 ? reference : null;
}

export function deliverableRoutes(isValidDate: (value: unknown) => value is string) {
  const routes = new Hono<{ Bindings: { DB: D1Database }; Variables: { principal: { id: string } } }>();

  routes.put("/:id/deliverables", async (c) => {
    const body = await c.req.json().catch(() => null);
    const evidenceReference = parseEvidence(body?.evidenceReference);
    const names: unknown = body?.deliverables;
    if (!evidenceReference || !Array.isArray(names) || names.length < 1 || names.length > 50 ||
        !names.every((name): name is string => typeof name === "string" && name.trim().length > 0 && name.trim().length <= 200)) {
      return c.json({ error: "provide the agreed deliverables and scope evidence" }, 400);
    }
    const projectId = c.req.param("id");
    const db = c.env.DB;
    const scopeId = crypto.randomUUID();
    const deliverables = names.map((name) => ({ id: crypto.randomUUID(), name: name.trim() }));
    try {
      await db.batch([
        db.prepare(`
          INSERT INTO project_deliverable_scopes (id, project_id, evidence_reference, recorded_by, recorded_at)
          SELECT ?, id, ?, ?, ? FROM projects
          WHERE id = ? AND status IN ('waiting_start', 'in_progress')
        `).bind(scopeId, evidenceReference, c.get("principal").id, Date.now(), projectId),
        ...deliverables.map(({ id, name }, index) => db.prepare(`
          INSERT INTO project_deliverables (id, scope_id, position, name) VALUES (?, ?, ?, ?)
        `).bind(id, scopeId, index, name)),
      ]);
    } catch {
      return c.json({ error: "project cannot register a new agreed scope" }, 409);
    }
    return c.json({ evidenceReference, deliverables }, 201);
  });

  routes.post("/:id/deliverables/:deliverableId/acceptance", async (c) => {
    const body = await c.req.json().catch(() => null);
    const evidenceReference = parseEvidence(body?.evidenceReference);
    const acceptedOn = body?.acceptedOn;
    if (!evidenceReference || !isValidDate(acceptedOn)) {
      return c.json({ error: "acceptance date and client evidence are required" }, 400);
    }
    const actor = c.get("principal").id;
    const result = await c.env.DB.prepare(`
      INSERT INTO project_deliverable_acceptances (deliverable_id, accepted_on, evidence_reference, recorded_by, recorded_at)
      SELECT deliverable.id, ?, ?, ?, ? FROM project_deliverables AS deliverable
      JOIN project_deliverable_scopes AS scope ON scope.id = deliverable.scope_id
      JOIN projects ON projects.id = scope.project_id
      WHERE deliverable.id = ? AND projects.id = ? AND projects.status = 'in_progress'
      ON CONFLICT(deliverable_id) DO NOTHING
    `).bind(acceptedOn, evidenceReference, actor, Date.now(), c.req.param("deliverableId"), c.req.param("id")).run();
    if (!result.meta.changes) return c.json({ error: "deliverable cannot record acceptance" }, 409);
    return c.json({ acceptedOn, evidenceReference, recordedBy: actor }, 201);
  });

  routes.get("/:id/deliverables", async (c) => {
    const [scope, rows] = await c.env.DB.batch([
      c.env.DB.prepare(`
        SELECT evidence_reference AS evidenceReference, recorded_by AS recordedBy, recorded_at AS recordedAt
        FROM project_deliverable_scopes WHERE project_id = ?
      `).bind(c.req.param("id")),
      c.env.DB.prepare(`
        SELECT deliverable.id, deliverable.name, acceptance.accepted_on AS acceptedOn,
          acceptance.evidence_reference AS evidenceReference, acceptance.recorded_by AS recordedBy,
          acceptance.recorded_at AS recordedAt
        FROM project_deliverables AS deliverable
        JOIN project_deliverable_scopes AS scope ON scope.id = deliverable.scope_id
        LEFT JOIN project_deliverable_acceptances AS acceptance ON acceptance.deliverable_id = deliverable.id
        WHERE scope.project_id = ? ORDER BY deliverable.position
      `).bind(c.req.param("id")),
    ]);
    const scopeRecord = scope.results[0] as {
      evidenceReference: string; recordedBy: string; recordedAt: number;
    } | undefined;
    if (!scopeRecord) return c.json({ error: "agreed scope not found" }, 404);
    const deliverables = rows.results as Array<{
      id: string; name: string; acceptedOn: string | null;
      evidenceReference: string | null; recordedBy: string | null; recordedAt: number | null;
    }>;
    return c.json({
      ...scopeRecord,
      deliverables: deliverables.map(({ id, name, acceptedOn, evidenceReference, recordedBy, recordedAt }) => ({
        id, name, acceptance: acceptedOn ? { acceptedOn, evidenceReference, recordedBy, recordedAt } : null,
      })),
    });
  });
  return routes;
}

export async function completeProject(db: D1Database, projectId: string, actor: string, now: number) {
  const eventId = crypto.randomUUID();
  const [history, project] = await db.batch([
    db.prepare(`
      INSERT INTO project_status_history (id, project_id, from_status, to_status, changed_by, changed_at)
      SELECT ?, projects.id, 'in_progress', 'completed', ?, ? FROM projects
      JOIN project_deliverable_scopes AS scope ON scope.project_id = projects.id
      WHERE projects.id = ? AND projects.status = 'in_progress'
        AND EXISTS (SELECT 1 FROM project_deliverables WHERE scope_id = scope.id)
        AND NOT EXISTS (
          SELECT 1 FROM project_deliverables AS deliverable
          LEFT JOIN project_deliverable_acceptances AS acceptance ON acceptance.deliverable_id = deliverable.id
          WHERE deliverable.scope_id = scope.id AND acceptance.deliverable_id IS NULL
        )
    `).bind(eventId, actor, now, projectId),
    db.prepare(`
      UPDATE projects SET status = 'completed', status_changed_at = ?, updated_at = ?
      WHERE id = ? AND status = 'in_progress'
        AND EXISTS (SELECT 1 FROM project_status_history WHERE id = ? AND project_id = projects.id AND to_status = 'completed')
    `).bind(now, now, projectId, eventId),
  ]);
  return history.meta.changes === 1 && project.meta.changes === 1;
}
