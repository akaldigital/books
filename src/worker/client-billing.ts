import { Hono } from "hono";
import { createJournalDraft, type ClientSource } from "./journals";

const receivable = "coa-accounts-receivable";
const serviceRevenue = "coa-service-revenue";
const customerAdvance = "coa-client-advances";

type Position = {
  journalId: string;
  clientReference: string;
  projectId: string | null;
  effectiveDate: string;
  evidenceReference: string;
  amountMinor: number;
  outstandingMinor: number;
};

const positionFields = `
  journal_id AS journalId, client_reference AS clientReference, project_id AS projectId,
  effective_date AS effectiveDate, evidence_reference AS evidenceReference,
  amount_minor AS amountMinor, outstanding_minor AS outstandingMinor
`;

function getPosition(db: D1Database, id: string, kind: "invoice" | "advance") {
  return db.prepare(`SELECT ${positionFields} FROM client_open_positions WHERE journal_id = ? AND kind = ?`)
    .bind(id, kind).first<Position>();
}

export function clientBillingRoutes(isValidDate: (value: unknown) => value is string) {
  const routes = new Hono<{ Bindings: { DB: D1Database }; Variables: { principal: { id: string } } }>();

  routes.get("/template", async (c) => {
    const date = c.req.query("acceptedOn");
    if (date !== undefined && !isValidDate(date)) return c.json({ error: "invalid acceptance date" }, 400);
    const advance = await c.env.DB.prepare("SELECT id FROM accounts WHERE id = ? AND account_class = 'liability'")
      .bind(customerAdvance).first<{ id: string }>();
    return c.json({
      suggestedEffectiveDate: c.req.query("deliveredOnAcceptance") === "true" ? date ?? null : null,
      suggestedAdvanceAccountId: advance?.id ?? null,
    });
  });

  for (const [path, kind] of [
    ["/invoices", "invoice"], ["/receipts", "receipt"],
    ["/advances", "advance"], ["/applications", "application"],
  ] as const) {
    routes.post(path, async (c) => {
      const body = await c.req.json().catch(() => null);
      const { amountMinor, effectiveDate, cashAccountId } = body ?? {};
      const evidenceReference = typeof body?.evidenceReference === "string" ? body.evidenceReference.trim() : "";
      if (!isValidDate(effectiveDate) || !evidenceReference || evidenceReference.length > 1000 ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return c.json({ error: "valid date, evidence and amount are required" }, 400);
      }
      const db = c.env.DB;
      const source: ClientSource = { kind, amountMinor, clientReference: "", projectId: null, invoiceId: null, advanceId: null };
      if (kind === "invoice" || kind === "advance") {
        source.clientReference = typeof body.clientReference === "string" ? body.clientReference.trim() : "";
        if (!source.clientReference || source.clientReference.length > 160) {
          return c.json({ error: "client reference is required" }, 400);
        }
        if (kind === "invoice" && body.projectId != null) {
          if (typeof body.projectId !== "string" || !await db.prepare("SELECT id FROM projects WHERE id = ?").bind(body.projectId).first()) {
            return c.json({ error: "unknown project" }, 400);
          }
          source.projectId = body.projectId;
        }
      } else {
        if (typeof body.invoiceId !== "string") return c.json({ error: "select a posted invoice" }, 400);
        const invoice = await getPosition(db, body.invoiceId, "invoice");
        if (!invoice || invoice.outstandingMinor < amountMinor) return c.json({ error: "invoice balance is unavailable or insufficient" }, 409);
        if (effectiveDate < invoice.effectiveDate) return c.json({ error: "allocation cannot precede its invoice" }, 409);
        source.invoiceId = invoice.journalId;
        source.clientReference = invoice.clientReference;
        source.projectId = invoice.projectId;
        if (kind === "application") {
          if (typeof body.advanceId !== "string") return c.json({ error: "select a posted advance" }, 400);
          const advance = await getPosition(db, body.advanceId, "advance");
          if (!advance || advance.effectiveDate > effectiveDate || advance.clientReference !== invoice.clientReference ||
              advance.outstandingMinor < amountMinor) {
            return c.json({ error: "advance is unavailable for this invoice or amount" }, 409);
          }
          source.advanceId = advance.journalId;
        }
      }

      if (kind === "receipt" || kind === "advance") {
        if (typeof cashAccountId !== "string" || !await db.prepare("SELECT id FROM accounts WHERE id = ? AND is_cash_account = 1").bind(cashAccountId).first()) {
          return c.json({ error: "select a cash or bank account" }, 400);
        }
      }
      const debitAccountId = kind === "invoice" ? receivable : kind === "application" ? customerAdvance : cashAccountId;
      const creditAccountId = kind === "invoice" ? serviceRevenue : kind === "advance" ? customerAdvance : receivable;
      const accountClasses = await db.prepare("SELECT id, account_class, is_cash_account FROM accounts WHERE id IN (?, ?)")
        .bind(debitAccountId, creditAccountId).all<{ id: string; account_class: string; is_cash_account: number }>();
      const classes = new Map(accountClasses.results.map((account) => [account.id, account]));
      const validControl = (id: string, accountClass: string) =>
        classes.get(id)?.account_class === accountClass && classes.get(id)?.is_cash_account === 0;
      if (classes.size !== 2 ||
          ((kind === "invoice" || kind === "receipt" || kind === "application") && !validControl(receivable, "asset")) ||
          (kind === "invoice" && !validControl(serviceRevenue, "income")) ||
          ((kind === "advance" || kind === "application") && !validControl(customerAdvance, "liability"))) {
        return c.json({ error: "required billing accounts are unavailable" }, 409);
      }
      const id = await createJournalDraft(db, c.get("principal").id, {
        effectiveDate, evidenceReference, clientSource: source,
        lines: [
          { accountId: debitAccountId, side: "debit", amountMinor },
          { accountId: creditAccountId, side: "credit", amountMinor },
        ],
      });
      return c.json({ id, status: "draft" }, 201);
    });
  }

  for (const [path, kind] of [["/invoices", "invoice"], ["/advances", "advance"]] as const) {
    routes.get(path, async (c) => {
      const client = c.req.query("clientReference") ?? null;
      const positions = await c.env.DB.prepare(`
        SELECT ${positionFields} FROM client_open_positions
        WHERE kind = ? AND outstanding_minor > 0 AND (? IS NULL OR client_reference = ?)
        ORDER BY effective_date, journal_id
      `).bind(kind, client, client).all<Position>();
      return c.json({ positions: positions.results });
    });

    routes.get(path + "/:id", async (c) => {
      const db = c.env.DB;
      const id = c.req.param("id");
      // Read the balance and its supporting allocations from the same D1 snapshot.
      const [positions, allocations] = await db.batch([
        db.prepare(`SELECT ${positionFields} FROM client_open_positions WHERE journal_id = ? AND kind = ?`).bind(id, kind),
        db.prepare(`
          SELECT source.journal_id AS journalId, source.kind, source.amount_minor AS amountMinor,
            journal.effective_date AS effectiveDate, journal.evidence_reference AS evidenceReference
          FROM client_journal_sources AS source
          JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
          WHERE ${kind === "invoice" ? "source.invoice_id" : "source.advance_id"} = ?
          ORDER BY journal.effective_date, source.journal_id
        `).bind(id),
      ]);
      const position = positions.results[0];
      if (!position) return c.json({ error: "posted record not found" }, 404);
      return c.json({ ...position, allocations: allocations.results });
    });
  }
  return routes;
}
