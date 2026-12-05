import { Hono, type MiddlewareHandler } from "hono";

type Principal = { id: string; role: "bookkeeper" | "leader" | "pic" };
type Bindings = Env & { DB: D1Database };
type Variables = { principal: Principal };
type App = Hono<{ Bindings: Bindings; Variables: Variables }>;

export function createApp(principal?: Principal) {
  const application: App = new Hono<{ Bindings: Bindings; Variables: Variables }>();

  application.get("/api/", (c) => c.json({ name: "Books" }));

  const requireBookkeeper: MiddlewareHandler<{ Bindings: Bindings; Variables: Variables }> = async (c, next) => {
    if (!principal) return c.notFound();
    if (principal.role !== "bookkeeper") return c.json({ error: "forbidden" }, 403);
    c.set("principal", principal);
    await next();
  };
  application.use("/api/transfers/*", requireBookkeeper);
  application.use("/api/reports/transfers/preview", requireBookkeeper);

  application.get("/api/reports/transfers/preview", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT id, name, balance_minor AS balanceMinor FROM accounts ORDER BY id",
    ).all<{ id: string; name: string; balanceMinor: number }>();
    return c.json({
      scope: "internal_transfers_only",
      publishable: false,
      accounts: results,
      totalCashMinor: results.reduce((total, account) => total + account.balanceMinor, 0),
    });
  });

  application.post("/api/transfers", async (c) => {
    const principal = c.get("principal");
    const body = await c.req.json<{ sourceAccountId?: unknown; destinationAccountId?: unknown; amountMinor?: unknown }>().catch(() => null);
    const { sourceAccountId, destinationAccountId, amountMinor } = body ?? {};
    if (typeof sourceAccountId !== "string" || typeof destinationAccountId !== "string" ||
        !sourceAccountId || !destinationAccountId || sourceAccountId === destinationAccountId ||
        typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      return c.json({ error: "invalid transfer" }, 400);
    }
    const id = crypto.randomUUID();
    const result = await c.env.DB.prepare(`
      INSERT INTO transfers (id, source_account_id, destination_account_id, amount_minor, status, created_by)
      SELECT ?, ?, ?, ?, 'draft', ?
      WHERE (SELECT COUNT(*) FROM accounts WHERE id IN (?, ?)) = 2
    `).bind(id, sourceAccountId, destinationAccountId, amountMinor, principal.id, sourceAccountId, destinationAccountId).run();
    if (!result.meta.changes) return c.json({ error: "two existing accounts are required" }, 400);
    return c.json({ id, status: "draft", sourceAccountId, destinationAccountId, amountMinor }, 201);
  });

  application.post("/api/transfers/:id/evidence", async (c) => {
    const body = await c.req.json<{ reference?: unknown }>().catch(() => null);
    if (typeof body?.reference !== "string" || !body.reference.trim()) return c.json({ error: "reference required" }, 400);
    const existing = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor, status FROM transfers WHERE evidence_reference = ? AND id != ? ORDER BY created_at DESC",
    ).bind(body.reference.trim(), c.req.param("id")).all();
    const result = await c.env.DB.prepare(
      "UPDATE transfers SET evidence_reference = ? WHERE id = ? AND status = 'draft'",
    ).bind(body.reference.trim(), c.req.param("id")).run();
    return result.meta.changes
      ? c.json({ evidenceReference: body.reference.trim(), duplicateEvidence: existing.results })
      : c.json({ error: "not found" }, 404);
  });

  application.post("/api/transfers/:id/review", async (c) => {
    const principal = c.get("principal");
    const result = await c.env.DB.prepare(
      "UPDATE transfers SET status = 'reviewed', reviewed_by = ? WHERE id = ? AND status = 'draft' AND length(trim(evidence_reference)) > 0",
    ).bind(principal.id, c.req.param("id")).run();
    return result.meta.changes ? c.json({ status: "reviewed" }) : c.json({ error: "not reviewable" }, 409);
  });

  application.post("/api/transfers/:id/post", async (c) => {
    const id = c.req.param("id");
    const transfer = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor FROM transfers WHERE id = ? AND status = 'reviewed' AND reviewed_by IS NOT NULL AND length(trim(evidence_reference)) > 0",
    ).bind(id).first<{ id: string; source_account_id: string; destination_account_id: string; amount_minor: number }>();
    if (!transfer) return c.json({ error: "not postable" }, 409);

    try {
      const [posted] = await c.env.DB.batch([
        c.env.DB.prepare("UPDATE transfers SET status = 'posted', posted_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'reviewed' AND reviewed_by IS NOT NULL AND length(trim(evidence_reference)) > 0").bind(id),
        c.env.DB.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) SELECT ?, id, destination_account_id, 'debit', amount_minor FROM transfers WHERE id = ? AND status = 'posted'").bind(`${id}:debit`, id),
        c.env.DB.prepare("INSERT INTO journal_entries (id, transfer_id, account_id, side, amount_minor) SELECT ?, id, source_account_id, 'credit', amount_minor FROM transfers WHERE id = ? AND status = 'posted'").bind(`${id}:credit`, id),
        c.env.DB.prepare("UPDATE accounts SET balance_minor = CASE WHEN balance_minor > 9007199254740991 - ? THEN -1 ELSE balance_minor + ? END WHERE id = ? AND EXISTS (SELECT 1 FROM journal_entries WHERE transfer_id = ? AND side = 'debit')").bind(transfer.amount_minor, transfer.amount_minor, transfer.destination_account_id, id),
        c.env.DB.prepare("UPDATE accounts SET balance_minor = balance_minor - ? WHERE id = ? AND EXISTS (SELECT 1 FROM journal_entries WHERE transfer_id = ? AND side = 'credit')").bind(transfer.amount_minor, transfer.source_account_id, id),
      ]);
      if (!posted.meta.changes) return c.json({ error: "not postable" }, 409);
      return c.json({ status: "posted" });
    } catch {
      return c.json({ error: "posting failed" }, 409);
    }
  });

  application.get("/api/transfers/:id", async (c) => {
    const transfer = await c.env.DB.prepare(
      "SELECT id, source_account_id, destination_account_id, amount_minor, evidence_reference, status FROM transfers WHERE id = ?",
    ).bind(c.req.param("id")).first();
    if (!transfer) return c.json({ error: "not found" }, 404);
    const entries = await c.env.DB.prepare("SELECT id, account_id, side, amount_minor FROM journal_entries WHERE transfer_id = ?")
      .bind(c.req.param("id")).all();
    return c.json({ transfer, entries: entries.results });
  });

  return application;
}
