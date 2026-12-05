import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { app } from "../src/worker/index";
import { createBooksAuth } from "../src/worker/auth";
import { applyTestMigrations } from "./worker-harness";

const miniflare = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default { fetch() { return new Response('ready') } }",
  d1Databases: { DB: "books-project-test-only" },
}));
let db: Awaited<ReturnType<typeof miniflare.getD1Database>>;
const authEnvironment = {
  get DB() { return db; },
  AUTH_URL: "http://localhost:8787",
  AUTH_SECRET: "test-only-project-secret-with-more-than-thirty-two-characters",
};
const cookies = new Map<string, string>();

beforeAll(async () => {
  db = await miniflare.getD1Database("DB");
  // Upgrade a database already on Ticket 07.
  await applyTestMigrations(db, (filename) => !filename.startsWith("0012_"));
  await applyTestMigrations(db, (filename) => filename.startsWith("0012_"));
  await db.prepare("INSERT INTO accounts (id, name, balance_minor, opening_balance_minor, is_cash_account) VALUES ('cash-b', 'Synthetic Cash', 300, 300, 1)").run();
  const now = Date.now();
  const rolesByUser: Array<{ id: string; roles: string[] }> = [
    { id: "project-pic-own", roles: ["pic"] },
    { id: "project-pic-other", roles: ["pic"] },
    { id: "project-pic-former", roles: ["pic"] },
    { id: "project-pic-none", roles: ["pic"] },
    { id: "project-leader", roles: ["leader"] },
    { id: "project-bookkeeper", roles: ["bookkeeper"] },
    { id: "project-leader-pic", roles: ["leader", "pic"] },
    { id: "project-bookkeeper-pic", roles: ["bookkeeper", "pic"] },
    { id: "project-no-role", roles: [] },
  ];
  for (const { id, roles } of rolesByUser) {
    const email = `${id}@example.test`;
    const auth = createBooksAuth(authEnvironment);
    const context = await auth.$context;
    const password = await context.password.hash("project-test-password");
    await db.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Synthetic Project User', ?, 1, ?, ?)")
      .bind(id, email, now, now).run();
    await db.prepare("INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)")
      .bind(`${id}-account`, id, id, password, now, now).run();
    await db.prepare("INSERT INTO books_members (user_id, created_at) VALUES (?, ?)").bind(id, now).run();
    for (const role of roles) {
      await db.prepare("INSERT INTO books_member_roles (id, user_id, role, granted_at) VALUES (?, ?, ?, ?)")
        .bind(`${id}-${role}`, id, role, now).run();
    }
    await db.prepare("DELETE FROM rateLimit").run();
    const login = await app.request("/api/auth/sign-in/email", {
      method: "POST", headers: { origin: authEnvironment.AUTH_URL, "content-type": "application/json" },
      body: JSON.stringify({ email, password: "project-test-password" }),
    }, authEnvironment);
    expect(login.status).toBe(200);
    cookies.set(id, login.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; "));
  }

  await db.prepare("INSERT INTO projects (id, name, status, status_changed_at, initial_target_date, current_target_date, created_by, created_at, updated_at) VALUES ('project-own', 'Alpha Internal', 'waiting_start', ?, '2026-12-15', '2026-12-20', 'project-leader', ?, ?), ('project-other', 'Beta Internal', 'in_progress', ?, '2026-11-01', '2026-11-10', 'project-leader', ?, ?), ('project-completed', 'Gamma Internal', 'completed', ?, '2026-10-01', '2026-10-01', 'project-leader', ?, ?)")
    .bind(now, now, now, now, now, now, now, now, now).run();
  await db.prepare("INSERT INTO project_assignments (id, project_id, pic_user_id, assigned_by, assigned_at, ended_at) VALUES ('project-own-old-pic', 'project-own', 'project-pic-former', 'project-leader', ?, ?), ('project-own-current-pic', 'project-own', 'project-pic-own', 'project-leader', ?, NULL), ('project-other-current-pic', 'project-other', 'project-pic-other', 'project-leader', ?, NULL), ('project-completed-current-pic', 'project-completed', 'project-pic-own', 'project-leader', ?, NULL)")
    .bind(now - 1000, now, now, now, now).run();
}, 30_000);
afterAll(async () => { await miniflare.dispose(); });

const list = async (userId: string) => app.request("/api/projects", {
  headers: { cookie: cookies.get(userId)!, origin: authEnvironment.AUTH_URL },
}, authEnvironment);
const authenticatedRequest = (userId: string, path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("cookie", cookies.get(userId)!);
  headers.set("origin", authEnvironment.AUTH_URL);
  return app.request(path, { ...init, headers }, authEnvironment);
};

describe("Project lifecycle", () => {
  it("requires a verified Books session to access project assignments", async () => {
    const anonymous = await app.request("/api/projects", { headers: { "x-user-id": "pic-user", "x-role": "pic" } }, authEnvironment);
    expect(anonymous.status).toBe(401);

    const ownProjectsResponse = await list("project-pic-own");
    expect(ownProjectsResponse.status).toBe(200);
    const ownProjects = await ownProjectsResponse.json<{ projects: Array<Record<string, unknown>> }>();
    expect(ownProjects.projects.map(({ id }) => id)).toEqual(["project-own", "project-completed"]);
    expect(ownProjects.projects[0]).toMatchObject({
      id: "project-own", status: "waiting_start", initialTargetDate: "2026-12-15", currentTargetDate: "2026-12-20",
    });
    expect((await app.request("/api/projects/project-other", {
      headers: { cookie: cookies.get("project-pic-own")!, origin: authEnvironment.AUTH_URL },
    }, authEnvironment)).status).toBe(404);
    const unassignedProjects = await list("project-pic-none");
    expect(unassignedProjects.status).toBe(200);
    await expect(unassignedProjects.json()).resolves.toMatchObject({ projects: [] });
    expect((await app.request("/api/projects/project-own", {
      headers: { cookie: cookies.get("project-pic-none")!, origin: authEnvironment.AUTH_URL },
    }, authEnvironment)).status).toBe(404);
    expect((await app.request("/api/projects/project-own", {
      headers: { cookie: cookies.get("project-pic-former")!, origin: authEnvironment.AUTH_URL },
    }, authEnvironment)).status).toBe(404);

    const leaderProjects = await (await list("project-leader")).json<{ projects: Array<Record<string, unknown>> }>();
    expect(leaderProjects.projects.map(({ id }) => id)).toEqual(["project-own", "project-other", "project-completed"]);
    const bookkeeperProjects = await (await list("project-bookkeeper")).json<{ projects: Array<Record<string, unknown>> }>();
    expect(bookkeeperProjects.projects).toHaveLength(3);
    const combinedLeaderProjects = await (await list("project-leader-pic")).json<{ projects: Array<Record<string, unknown>> }>();
    expect(combinedLeaderProjects.projects).toHaveLength(3);
    const combinedBookkeeperProjects = await (await list("project-bookkeeper-pic")).json<{ projects: Array<Record<string, unknown>> }>();
    expect(combinedBookkeeperProjects.projects).toHaveLength(3);
    expect((await list("project-no-role")).status).toBe(403);

    expect((await authenticatedRequest("project-bookkeeper", "/api/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Forbidden Project", picUserId: "project-pic-own", initialTargetDate: "2027-01-31" }),
    })).status).toBe(403);
    expect((await authenticatedRequest("project-no-role", "/api/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Forbidden Project", picUserId: "project-pic-own", initialTargetDate: "2027-01-31" }),
    })).status).toBe(403);

    const createProject = async (name: string, picUserId: string) => authenticatedRequest("project-leader", "/api/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, picUserId, initialTargetDate: "2026-12-30" }),
    });
    expect((await authenticatedRequest("project-leader", "/api/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Missing PIC", initialTargetDate: "2026-12-30" }),
    })).status).toBe(400);
    expect((await authenticatedRequest("project-leader", "/api/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Invalid Target", picUserId: "project-pic-own", initialTargetDate: "2026-02-30" }),
    })).status).toBe(400);
    const createdResponse = await createProject("Synthetic Project One", "project-pic-own");
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json<{ project: { id: string; status: string; initialTargetDate: string; currentTargetDate: string; picUserId: string } }>();
    expect(created.project).toMatchObject({
      status: "waiting_start", initialTargetDate: "2026-12-30", currentTargetDate: "2026-12-30", picUserId: "project-pic-own",
    });
    const projectId = created.project.id;

    expect((await authenticatedRequest("project-leader", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(403);
    expect((await authenticatedRequest("project-bookkeeper", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(403);
    expect((await authenticatedRequest("project-pic-other", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(404);
    await db.prepare(`CREATE TRIGGER reject_start_history BEFORE INSERT ON project_status_history WHEN NEW.project_id = '${projectId}' AND NEW.to_status = 'in_progress' BEGIN SELECT RAISE(ABORT, 'synthetic status history failure'); END`).run();
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(409);
    const failedStart = await authenticatedRequest("project-pic-own", `/api/projects/${projectId}`, { method: "GET" });
    await expect(failedStart.json()).resolves.toMatchObject({
      project: { status: "waiting_start", statusHistory: [{ fromStatus: null, toStatus: "waiting_start" }] },
    });
    await db.prepare("DROP TRIGGER reject_start_history").run();
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(200);
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(409);
    const completeBeforeEvidence = await authenticatedRequest("project-leader", `/api/projects/${projectId}/complete`, { method: "POST" });
    expect(completeBeforeEvidence.status).toBe(409);
    expect(await completeBeforeEvidence.json()).toMatchObject({ error: "deliverable acceptance evidence is unavailable or project cannot be completed" });

    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}/targets`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ currentTargetDate: "2027-01-15" }),
    })).status).toBe(403);
    const targetsResponse = await authenticatedRequest("project-leader", `/api/projects/${projectId}/targets`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ currentTargetDate: "2027-01-15" }),
    });
    expect(targetsResponse.status).toBe(200);
    await expect(targetsResponse.json()).resolves.toMatchObject({
      project: { initialTargetDate: "2026-12-30", currentTargetDate: "2027-01-15" },
    });

    expect((await authenticatedRequest("project-bookkeeper", `/api/projects/${projectId}/assignment`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ picUserId: "project-pic-other" }),
    })).status).toBe(403);
    expect((await authenticatedRequest("project-leader", `/api/projects/${projectId}/assignment`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ picUserId: "project-no-role" }),
    })).status).toBe(400);
    await db.prepare(`CREATE TRIGGER reject_assignment_history BEFORE INSERT ON project_assignments WHEN NEW.project_id = '${projectId}' AND NEW.pic_user_id = 'project-pic-other' BEGIN SELECT RAISE(ABORT, 'synthetic assignment history failure'); END`).run();
    expect((await authenticatedRequest("project-leader", `/api/projects/${projectId}/assignment`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ picUserId: "project-pic-other" }),
    })).status).toBe(409);
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}`, { method: "GET" })).status).toBe(200);
    await db.prepare("DROP TRIGGER reject_assignment_history").run();
    const reassignResponse = await authenticatedRequest("project-leader", `/api/projects/${projectId}/assignment`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ picUserId: "project-pic-other" }),
    });
    expect(reassignResponse.status).toBe(200);
    await expect(reassignResponse.json()).resolves.toMatchObject({ project: { picUserId: "project-pic-other" } });
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${projectId}`, { method: "GET" })).status).toBe(404);
    const reassignedDetail = await authenticatedRequest("project-pic-other", `/api/projects/${projectId}`, { method: "GET" });
    expect(reassignedDetail.status).toBe(200);
    await expect(reassignedDetail.json()).resolves.toMatchObject({
      project: { picUserId: "project-pic-other", status: "in_progress", initialTargetDate: "2026-12-30", currentTargetDate: "2027-01-15" },
    });
    expect((await authenticatedRequest("project-pic-other", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(409);
    expect((await authenticatedRequest("project-pic-former", `/api/projects/${projectId}/start`, { method: "POST" })).status).toBe(404);

    expect((await authenticatedRequest("project-leader", `/api/projects/${projectId}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "  " }),
    })).status).toBe(400);
    expect((await authenticatedRequest("project-pic-other", `/api/projects/${projectId}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "not authorized" }),
    })).status).toBe(403);
    await db.prepare(`CREATE TRIGGER reject_cancel_history BEFORE INSERT ON project_status_history WHEN NEW.project_id = '${projectId}' AND NEW.to_status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'synthetic status history failure'); END`).run();
    expect((await authenticatedRequest("project-leader", `/api/projects/${projectId}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Synthetic rejected cancellation" }),
    })).status).toBe(409);
    const failedCancel = await authenticatedRequest("project-leader", `/api/projects/${projectId}`, { method: "GET" });
    await expect(failedCancel.json()).resolves.toMatchObject({
      project: { status: "in_progress", statusHistory: [
        { fromStatus: null, toStatus: "waiting_start" },
        { fromStatus: "waiting_start", toStatus: "in_progress" },
      ] },
    });
    await db.prepare("DROP TRIGGER reject_cancel_history").run();
    const cancelResponse = await authenticatedRequest("project-leader", `/api/projects/${projectId}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Synthetic client cancellation" }),
    });
    expect(cancelResponse.status).toBe(200);
    const cancelled = await authenticatedRequest("project-leader", `/api/projects/${projectId}`, { method: "GET" });
    await expect(cancelled.json()).resolves.toMatchObject({
      project: {
        status: "cancelled",
        cancellationReason: "Synthetic client cancellation",
        statusHistory: [
          { fromStatus: null, toStatus: "waiting_start" },
          { fromStatus: "waiting_start", toStatus: "in_progress" },
          { fromStatus: "in_progress", toStatus: "cancelled", reason: "Synthetic client cancellation" },
        ],
      },
    });

    const comboProjectResponse = await createProject("Synthetic Combined Role Project", "project-leader-pic");
    const comboProject = await comboProjectResponse.json<{ project: { id: string } }>();
    expect(comboProjectResponse.status).toBe(201);
    expect((await authenticatedRequest("project-leader-pic", `/api/projects/${comboProject.project.id}/start`, { method: "POST" })).status).toBe(200);
    const clientPath = "/api/journals/client/invoices";
    const lifecycleResponse = await createProject("Synthetic Lifecycle Completion", "project-pic-own");
    expect(lifecycleResponse.status).toBe(201);
    const { project: lifecycle } = await lifecycleResponse.json<{ project: { id: string } }>();
    const completedId = lifecycle.id;
    const lifecyclePath = "/api/projects/" + completedId;
    const complete = (user: string) => authenticatedRequest(user, lifecyclePath + "/complete", { method: "POST" });
    const projectWrite = (user: string, path: string, payload: unknown, method = "POST") =>
      authenticatedRequest(user, lifecyclePath + path, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      });
    const scope = { evidenceReference: "synthetic://agreed-scope", deliverables: ["First agreed result", "Second agreed result"] };
    expect((await projectWrite("project-pic-own", "/deliverables", scope, "PUT")).status).toBe(403);
    expect((await projectWrite("project-bookkeeper", "/deliverables", scope, "PUT")).status).toBe(403);
    const scoped = await projectWrite("project-leader", "/deliverables", scope, "PUT");
    expect(scoped.status).toBe(201);
    const { deliverables } = await scoped.json<{ deliverables: Array<{ id: string; name: string }> }>();
    const evidence = { acceptedOn: "2026-12-01", evidenceReference: "synthetic://client-acceptance" };
    const record = (user: string, index: number, payload: unknown = evidence) =>
      projectWrite(user, "/deliverables/" + deliverables[index].id + "/acceptance", payload);
    expect((await record("project-leader", 0)).status).toBe(409);
    expect((await complete("project-leader")).status).toBe(409);
    expect((await authenticatedRequest("project-pic-own", lifecyclePath + "/start", { method: "POST" })).status).toBe(200);
    expect((await record("project-pic-own", 0)).status).toBe(403);
    expect((await record("project-leader", 0, { ...evidence, evidenceReference: "" })).status).toBe(400);
    expect((await authenticatedRequest("project-leader",
      "/api/projects/" + comboProject.project.id + "/deliverables/" + deliverables[0].id + "/acceptance", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(evidence),
      })).status).toBe(409);
    expect((await record("project-leader", 0)).status).toBe(201);
    expect((await complete("project-leader")).status).toBe(409);
    expect((await projectWrite("project-leader", "/deliverables", { ...scope, deliverables: [scope.deliverables[0]] }, "PUT")).status).toBe(409);
    const completedInvoice = await authenticatedRequest("project-bookkeeper", clientPath, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: completedId, clientReference: "project-synthetic-client", effectiveDate: "2026-11-30",
        evidenceReference: "synthetic://project-invoice", amountMinor: 40 }),
    });
    expect(completedInvoice.status).toBe(201);
    const { id: completedInvoiceId } = await completedInvoice.json<{ id: string }>();
    const completedJournal = "/api/journals/" + completedInvoiceId;
    for (const step of ["review", "post"]) {
      expect((await authenticatedRequest("project-bookkeeper", completedJournal + "/" + step, { method: "POST" })).status).toBe(200);
    }
    expect((await record("project-leader", 1)).status).toBe(201);
    expect((await complete("project-pic-own")).status).toBe(403);
    expect((await complete("project-bookkeeper")).status).toBe(403);
    await db.prepare(`CREATE TRIGGER reject_completion_history BEFORE INSERT ON project_status_history WHEN NEW.project_id = '${completedId}' AND NEW.to_status = 'completed' BEGIN SELECT RAISE(ABORT, 'synthetic completion history failure'); END`).run();
    expect((await complete("project-leader")).status).toBe(409);
    const failedCompletion = await authenticatedRequest("project-leader", lifecyclePath);
    expect(await failedCompletion.json()).toMatchObject({ project: {
      status: "in_progress", statusHistory: [{ toStatus: "waiting_start" }, { toStatus: "in_progress" }],
    } });
    await db.prepare("DROP TRIGGER reject_completion_history").run();
    const completion = await Promise.all([complete("project-leader"), complete("project-leader")]);
    expect(completion.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await record("project-leader", 1)).status).toBe(409);
    const stored = await authenticatedRequest("project-leader", lifecyclePath + "/deliverables");
    expect(await stored.json()).toMatchObject({
      evidenceReference: scope.evidenceReference,
      deliverables: [
        { name: scope.deliverables[0], acceptance: { ...evidence, recordedBy: "project-leader" } },
        { name: scope.deliverables[1], acceptance: { ...evidence, recordedBy: "project-leader" } },
      ],
    });
    expect((await authenticatedRequest("project-pic-own", lifecyclePath + "/deliverables")).status).toBe(403);
    const closed = await authenticatedRequest("project-pic-own", lifecyclePath);
    expect(await closed.json()).toMatchObject({ project: {
      status: "completed", statusChangedAt: expect.any(Number),
      statusHistory: [
        { toStatus: "waiting_start" }, { toStatus: "in_progress" }, { fromStatus: "in_progress", toStatus: "completed" },
      ],
    } });
    expect(await (await authenticatedRequest("project-bookkeeper", clientPath + "/" + completedInvoiceId)).json())
      .toMatchObject({ projectId: completedId, outstandingMinor: 40 });
    const prestartCancellationResponse = await createProject("Synthetic Prestart Cancellation", "project-pic-own");
    const prestartProject = await prestartCancellationResponse.json<{ project: { id: string } }>();
    expect(prestartCancellationResponse.status).toBe(201);
    expect((await authenticatedRequest("project-leader", `/api/projects/${prestartProject.project.id}/cancel`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Synthetic client cancelled before start" }),
    })).status).toBe(200);
    const prestartDetail = await authenticatedRequest("project-leader", `/api/projects/${prestartProject.project.id}`, { method: "GET" });
    await expect(prestartDetail.json()).resolves.toMatchObject({
      project: {
        status: "cancelled",
        statusHistory: [
          { fromStatus: null, toStatus: "waiting_start" },
          { fromStatus: "waiting_start", toStatus: "cancelled", reason: "Synthetic client cancelled before start" },
        ],
      },
    });
    const picDetail = await authenticatedRequest("project-pic-own", `/api/projects/${prestartProject.project.id}`);
    expect(picDetail.status).toBe(200);
    const { project: picView } = await picDetail.json<{ project: Record<string, unknown> }>();
    expect(picView).toMatchObject({
      status: "cancelled", initialTargetDate: "2026-12-30",
      statusHistory: [
        { fromStatus: null, toStatus: "waiting_start", changedAt: expect.any(Number) },
        { fromStatus: "waiting_start", toStatus: "cancelled", changedAt: expect.any(Number) },
      ],
    });
    expect(picView).not.toHaveProperty("cancellationReason");
    expect(picView).not.toHaveProperty("statusHistory.1.reason");
    expect(picView).not.toHaveProperty("statusHistory.1.changedBy");
    const picList = await list("project-pic-own");
    expect(picList.status).toBe(200);
    const { projects: picProjects } = await picList.json<{ projects: Array<{ id: string }> }>();
    const assignedProject = picProjects.find(({ id }) => id === prestartProject.project.id);
    expect(assignedProject).toBeDefined();
    expect(assignedProject).not.toHaveProperty("cancellationReason");
    expect((await authenticatedRequest("project-pic-own", `/api/projects/${prestartProject.project.id}/start`, { method: "POST" })).status).toBe(409);
    expect((await authenticatedRequest("project-leader", `/api/projects/${prestartProject.project.id}/targets`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ currentTargetDate: "2027-02-01" }),
    })).status).toBe(409);
    const deniedUnauthenticatedCreate = await app.request("/api/projects", {
      method: "POST", headers: { "x-user-id": "project-leader", "x-role": "leader", "content-type": "application/json" },
      body: JSON.stringify({ name: "Spoofed Project", picUserId: "project-pic-own", initialTargetDate: "2026-12-30" }),
    }, { DB: db });
    expect(deniedUnauthenticatedCreate.status).toBe(503);
  }, 30000);
});

describe("Project finance", () => {
  it("traces contract, receipts, and cost allocations within each role's project scope", async () => {
    const leader = "project-leader";
    const bookkeeper = "project-bookkeeper";
    const firstPic = "project-pic-own";
    const secondPic = "project-pic-other";
    const write = (user: string, path: string, payload?: unknown, method = "POST") =>
      authenticatedRequest(user, path, {
        method,
        ...(payload === undefined ? {} : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      });
    const createProject = async (name: string, picUserId: string) => {
      const response = await write(leader, "/api/projects", { name, picUserId, initialTargetDate: "2026-12-28" });
      expect(response.status).toBe(201);
      return (await response.json<{ project: { id: string } }>()).project.id;
    };
    const createDraft = async (path: string, input: unknown) => {
      const response = await write(bookkeeper, "/api/journals" + path, input);
      expect(response.status).toBe(201);
      return (await response.json<{ id: string }>()).id;
    };
    const post = async (id: string) => {
      expect((await write(bookkeeper, "/api/journals/" + id + "/review")).status).toBe(200);
      expect((await write(bookkeeper, "/api/journals/" + id + "/post")).status).toBe(200);
    };
    const projectId = await createProject("Synthetic Finance One", firstPic);
    const otherProjectId = await createProject("Synthetic Finance Two", secondPic);
    const path = "/api/projects/" + projectId;
    const detail = async (user: string, id = projectId) => {
      const response = await authenticatedRequest(user, "/api/projects/" + id);
      expect(response.status).toBe(200);
      return (await response.json<{ project: Record<string, unknown> }>()).project;
    };

    const contract = { amountMinor: 140, evidenceReference: "synthetic://contract" };
    expect((await write(firstPic, path + "/contract", contract, "PUT")).status).toBe(403);
    expect((await write(bookkeeper, path + "/contract", contract, "PUT")).status).toBe(200);
    const invoice = await createDraft("/client/invoices", {
      projectId, clientReference: "synthetic-project-client", amountMinor: 40,
      effectiveDate: "2026-11-30", evidenceReference: "synthetic://project-invoice",
    });
    expect(await detail(firstPic)).toMatchObject({
      financialSummary: { contractValueMinor: 140, billedMinor: 0, outstandingMinor: 0 },
    });
    await post(invoice);

    const expense = {
      amountMinor: 10, counterpartyReference: "synthetic-vendor", category: "honorarium",
      effectiveDate: "2026-11-30", cashAccountId: "cash-b",
    };
    const direct = await createDraft("/expenses/direct", {
      ...expense, projectId, evidenceReference: "synthetic://project-direct-expense",
    });
    await post(direct);
    const shared = await createDraft("/expenses/direct", {
      ...expense, evidenceReference: "synthetic://project-shared-expense",
    });
    const shares = [{ projectId, amountMinor: 7 }, { projectId: otherProjectId, amountMinor: 3 }];
    const allocate = (user: string, id: string, amounts = shares) =>
      write(user, "/api/journals/expenses/" + id + "/project-allocations", { basis: "Synthetic usage records", shares: amounts });
    expect((await allocate(bookkeeper, direct)).status).toBe(409);
    expect((await allocate(bookkeeper, shared)).status).toBe(409);
    await post(shared);
    expect((await allocate(firstPic, shared)).status).toBe(403);
    expect((await allocate(leader, shared)).status).toBe(403);
    expect((await allocate(bookkeeper, shared, [{ projectId, amountMinor: 6 }, shares[1]])).status).toBe(409);
    const raced = await Promise.all([allocate(bookkeeper, shared), allocate(bookkeeper, shared)]);
    expect(raced.map(({ status }) => status).sort()).toEqual([201, 409]);

    expect((await write(firstPic, path + "/start")).status).toBe(200);
    const scope = await write(leader, path + "/deliverables", {
      evidenceReference: "synthetic://finance-scope", deliverables: ["Agreed result"],
    }, "PUT");
    expect(scope.status).toBe(201);
    const { deliverables } = await scope.json<{ deliverables: Array<{ id: string }> }>();
    expect((await write(leader, path + "/deliverables/" + deliverables[0].id + "/acceptance", {
      acceptedOn: "2026-12-01", evidenceReference: "synthetic://finance-acceptance",
    })).status).toBe(201);
    expect((await write(leader, path + "/complete")).status).toBe(200);
    expect(await detail(firstPic)).toMatchObject({
      status: "completed", financialSummary: { billedMinor: 40, paymentsMinor: 0, outstandingMinor: 40, costsMinor: 17 },
    });
    const receipt = await createDraft("/client/receipts", {
      invoiceId: invoice, amountMinor: 15, cashAccountId: "cash-b",
      effectiveDate: "2026-12-02", evidenceReference: "synthetic://project-receipt",
    });
    await post(receipt);
    const invoicePosition = await authenticatedRequest(bookkeeper, "/api/journals/client/invoices/" + invoice);
    expect(invoicePosition.status).toBe(200);
    expect(await invoicePosition.json()).toMatchObject({
      outstandingMinor: 25, allocations: [{ journalId: receipt, evidenceReference: "synthetic://project-receipt" }],
    });

    const picView = await detail(firstPic);
    expect(picView).toMatchObject({
      status: "completed",
      financialSummary: { contractValueMinor: 140, billedMinor: 40, paymentsMinor: 15, outstandingMinor: 25, costsMinor: 17 },
    });
    expect(picView).not.toHaveProperty("financialDetails");
    expect(JSON.stringify(picView)).not.toContain("synthetic://");
    expect((await authenticatedRequest(secondPic, path)).status).toBe(404);
    expect((await authenticatedRequest(firstPic, "/api/projects/" + otherProjectId)).status).toBe(404);
    expect((await authenticatedRequest(firstPic, "/api/journals/" + shared)).status).toBe(403);
    expect(await detail(bookkeeper)).toMatchObject({
      financialDetails: {
        outstandingMinor: 25, costsMinor: 17, contract,
        sources: expect.arrayContaining([
          expect.objectContaining({ journalId: invoice, kind: "invoice", amountMinor: 40, evidenceReference: "synthetic://project-invoice" }),
          expect.objectContaining({ journalId: receipt, kind: "receipt", amountMinor: 15, evidenceReference: "synthetic://project-receipt" }),
          expect.objectContaining({ journalId: direct, kind: "direct_cost", amountMinor: 10, evidenceReference: "synthetic://project-direct-expense" }),
          expect.objectContaining({ journalId: shared, kind: "shared_cost", amountMinor: 7,
            evidenceReference: "synthetic://project-shared-expense", allocationBasis: "Synthetic usage records" }),
        ]),
      },
    });
    expect(await detail(bookkeeper, otherProjectId)).toMatchObject({
      financialDetails: { costsMinor: 3, sources: [expect.objectContaining({ journalId: shared, amountMinor: 3 })] },
    });
    const { projects } = await (await list(leader)).json<{ projects: Array<Record<string, unknown>> }>();
    expect(projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: projectId, financialSummary: expect.objectContaining({ costsMinor: 17 }) }),
      expect.objectContaining({ id: otherProjectId, financialSummary: expect.objectContaining({ costsMinor: 3 }) }),
    ]));
    expect(JSON.stringify(projects)).not.toContain("synthetic://");
    expect(await detail("project-bookkeeper-pic")).toMatchObject({
      financialSummary: { outstandingMinor: 25 }, financialDetails: { outstandingMinor: 25 },
    });
  }, 30_000);
});
