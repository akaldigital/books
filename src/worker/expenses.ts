import { Hono } from "hono";
import { createJournalDraft, type ExpenseSource } from "./journals";

const categories = new Map([
  ["subscription", "coa-subscriptions"],
  ["honorarium", "coa-honoraria"],
  ["routine", "coa-operating-expense"],
]);
const vendorPayable = "coa-vendor-payables";
const staffPayable = "coa-staff-reimbursements";

type Payable = {
  journalId: string;
  kind: "vendor_bill" | "staff_advance";
  counterpartyReference: string;
  projectId: string | null;
  effectiveDate: string;
  evidenceReference: string;
  amountMinor: number;
  outstandingMinor: number;
};

const payableFields = `
  journal_id AS journalId, kind, counterparty_reference AS counterpartyReference, project_id AS projectId,
  effective_date AS effectiveDate, evidence_reference AS evidenceReference,
  amount_minor AS amountMinor, outstanding_minor AS outstandingMinor
`;

export function expenseRoutes(isValidDate: (value: unknown) => value is string) {
  const routes = new Hono<{ Bindings: { DB: D1Database }; Variables: { principal: { id: string } } }>();

  routes.get("/template", async (c) => {
    const category = c.req.query("category") ?? "routine";
    const suggestedAccount = categories.get(category);
    const serviceReceivedOn = c.req.query("serviceReceivedOn");
    if (!suggestedAccount || (serviceReceivedOn !== undefined && !isValidDate(serviceReceivedOn))) {
      return c.json({ error: "invalid category or service receipt date" }, 400);
    }
    const { results: accounts } = await c.env.DB.prepare(
      "SELECT id, name FROM accounts WHERE account_class = 'expense' ORDER BY name, id",
    ).all<{ id: string; name: string }>();
    return c.json({
      suggestedExpenseAccountId: accounts.some(({ id }) => id === suggestedAccount) ? suggestedAccount : null,
      suggestedEffectiveDate: serviceReceivedOn ?? null,
      accounts,
    });
  });

  for (const [path, kind] of [
    ["/direct", "direct"], ["/vendor-bills", "vendor_bill"],
    ["/staff-advances", "staff_advance"], ["/settlements", "settlement"],
  ] as const) {
    routes.post(path, async (c) => {
      const body = await c.req.json().catch(() => null);
      const { effectiveDate, amountMinor, cashAccountId } = body ?? {};
      const evidenceReference = typeof body?.evidenceReference === "string" ? body.evidenceReference.trim() : "";
      if (!isValidDate(effectiveDate) || !evidenceReference || evidenceReference.length > 1000 ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return c.json({ error: "valid date, evidence and amount are required" }, 400);
      }
      const db = c.env.DB;
      if (kind === "direct" || kind === "settlement") {
        if (typeof cashAccountId !== "string" || !await db.prepare(
          "SELECT id FROM accounts WHERE id = ? AND is_cash_account = 1",
        ).bind(cashAccountId).first()) return c.json({ error: "select a cash or bank account" }, 400);
      }

      const source: ExpenseSource = {
        kind, amountMinor, category: null, counterpartyReference: "", projectId: null,
        payableId: null, expenseAccountId: null,
      };
      let debitAccountId: string;
      let creditAccountId: string;
      if (kind === "settlement") {
        if (typeof body.payableId !== "string") return c.json({ error: "select a posted payable" }, 400);
        const payable = await db.prepare(`SELECT ${payableFields} FROM expense_open_payables WHERE journal_id = ?`)
          .bind(body.payableId).first<Payable>();
        if (!payable || payable.effectiveDate > effectiveDate || payable.outstandingMinor < amountMinor) {
          return c.json({ error: "payable balance is unavailable or insufficient" }, 409);
        }
        source.payableId = payable.journalId;
        source.counterpartyReference = payable.counterpartyReference;
        source.projectId = payable.projectId;
        debitAccountId = payable.kind === "vendor_bill" ? vendorPayable : staffPayable;
        creditAccountId = cashAccountId;
      } else {
        source.counterpartyReference = typeof body.counterpartyReference === "string" ? body.counterpartyReference.trim() : "";
        const category = body.category ?? "routine";
        const suggestion = categories.get(category);
        const expenseAccountId = body.expenseAccountId ?? suggestion;
        if (!source.counterpartyReference || source.counterpartyReference.length > 160 ||
            !suggestion || typeof expenseAccountId !== "string" || !await db.prepare(
              "SELECT id FROM accounts WHERE id = ? AND account_class = 'expense'",
            ).bind(expenseAccountId).first()) {
          return c.json({ error: "valid counterparty, category and expense account are required" }, 400);
        }
        source.category = category;
        source.expenseAccountId = expenseAccountId;
        if (body.projectId != null) {
          if (typeof body.projectId !== "string" || !await db.prepare("SELECT id FROM projects WHERE id = ?").bind(body.projectId).first()) {
            return c.json({ error: "unknown project" }, 400);
          }
          source.projectId = body.projectId;
        }
        debitAccountId = expenseAccountId;
        creditAccountId = kind === "direct" ? cashAccountId : kind === "vendor_bill" ? vendorPayable : staffPayable;
      }

      const liability = kind === "settlement" ? debitAccountId : kind === "direct" ? null : creditAccountId;
      if (liability && !await db.prepare("SELECT id FROM accounts WHERE id = ? AND account_class = 'liability'").bind(liability).first()) {
        return c.json({ error: "required liability account is unavailable" }, 409);
      }
      const id = await createJournalDraft(db, c.get("principal").id, {
        effectiveDate, evidenceReference, expenseSource: source,
        lines: [
          { accountId: debitAccountId, side: "debit", amountMinor },
          { accountId: creditAccountId, side: "credit", amountMinor },
        ],
      });
      return c.json({ id, status: "draft" }, 201);
    });
  }

  routes.get("/payables", async (c) => {
    const { results } = await c.env.DB.prepare(`
      SELECT ${payableFields} FROM expense_open_payables WHERE outstanding_minor > 0
      ORDER BY effective_date, journal_id
    `).all<Payable>();
    return c.json({ payables: results });
  });

  routes.get("/payables/:id", async (c) => {
    const id = c.req.param("id");
    const db = c.env.DB;
    const [positions, settlements] = await db.batch([
      db.prepare(`SELECT ${payableFields} FROM expense_open_payables WHERE journal_id = ?`).bind(id),
      db.prepare(`
        SELECT source.journal_id AS journalId, source.amount_minor AS amountMinor,
          journal.effective_date AS effectiveDate, journal.evidence_reference AS evidenceReference
        FROM expense_journal_sources AS source
        JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
        WHERE source.payable_id = ? ORDER BY journal.effective_date, source.journal_id
      `).bind(id),
    ]);
    const payable = positions.results[0];
    if (!payable) return c.json({ error: "posted payable not found" }, 404);
    return c.json({ ...payable, settlements: settlements.results });
  });

  return routes;
}
