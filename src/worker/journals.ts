import { Hono } from "hono";

type TaxSource = { journalId: string; lineNumber: number };
type TransactionKind = "manual" | "asset_purchase" | "owner_capital" | "owner_loan" | "tax_payment";

export type ClientSource = {
  kind: "invoice" | "receipt" | "advance" | "application";
  clientReference: string;
  projectId: string | null;
  invoiceId: string | null;
  advanceId: string | null;
  amountMinor: number;
};

export type ExpenseSource = {
  kind: "direct" | "vendor_bill" | "staff_advance" | "settlement";
  category: string | null;
  counterpartyReference: string;
  projectId: string | null;
  payableId: string | null;
  expenseAccountId: string | null;
  amountMinor: number;
};

export type JournalLine = { accountId: string; side: "debit" | "credit"; amountMinor: number };

function isJournalLine(value: unknown): value is JournalLine {
  if (!value || typeof value !== "object") return false;
  const line = value as Partial<JournalLine>;
  return typeof line.accountId === "string" && line.accountId.length > 0 &&
    (line.side === "debit" || line.side === "credit") &&
    typeof line.amountMinor === "number" && Number.isSafeInteger(line.amountMinor) && line.amountMinor > 0;
}

// Domain flows can create drafts with this contract after validating their own source records.
export async function createJournalDraft(
  db: D1Database,
  actor: string,
  draft: {
    effectiveDate: string; evidenceReference: string; lines: JournalLine[];
    kind?: TransactionKind; taxSource?: TaxSource; clientSource?: ClientSource; expenseSource?: ExpenseSource;
  },
) {
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare(`
      INSERT INTO general_journals (id, effective_date, evidence_reference, created_by, transaction_kind)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, draft.effectiveDate, draft.evidenceReference, actor, draft.kind ?? "manual"),
    ...draft.lines.map((line, index) => db.prepare(`
      INSERT INTO general_journal_lines (journal_id, line_number, account_id, side, amount_minor)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, index + 1, line.accountId, line.side, line.amountMinor)),
    ...(draft.taxSource ? [db.prepare(`
      INSERT INTO tax_payment_sources (payment_journal_id, liability_journal_id, liability_line_number)
      VALUES (?, ?, ?)
    `).bind(id, draft.taxSource.journalId, draft.taxSource.lineNumber)] : []),
    ...(draft.clientSource ? [db.prepare(`
      INSERT INTO client_journal_sources
        (journal_id, kind, client_reference, project_id, invoice_id, advance_id, amount_minor)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(id, draft.clientSource.kind, draft.clientSource.clientReference, draft.clientSource.projectId,
      draft.clientSource.invoiceId, draft.clientSource.advanceId, draft.clientSource.amountMinor)] : []),
    ...(draft.expenseSource ? [db.prepare(`
      INSERT INTO expense_journal_sources
        (journal_id, kind, category, counterparty_reference, project_id, payable_id, expense_account_id, amount_minor)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(id, draft.expenseSource.kind, draft.expenseSource.category, draft.expenseSource.counterpartyReference,
      draft.expenseSource.projectId, draft.expenseSource.payableId, draft.expenseSource.expenseAccountId,
      draft.expenseSource.amountMinor)] : []),
  ]);
  return id;
}

// The posting ID binds cash updates to the request that won the status transition.
export async function postReviewedJournal(db: D1Database, id: string, actor: string) {
  const postingId = crypto.randomUUID();
  const [posted] = await db.batch([
    db.prepare(`
      UPDATE general_journals
      SET status = 'posted', posted_by = ?, posted_at = CURRENT_TIMESTAMP, posting_id = ?
      WHERE id = ? AND status = 'reviewed' AND reviewed_by IS NOT NULL
        AND (SELECT COUNT(*) FROM general_journal_lines WHERE journal_id = ?) >= 2
        AND (SELECT SUM(CASE side WHEN 'debit' THEN amount_minor ELSE -amount_minor END)
          FROM general_journal_lines WHERE journal_id = ?) = 0
        AND (transaction_kind = 'manual' OR NOT EXISTS (
          SELECT 1 FROM general_journal_lines AS line
          JOIN accounts AS account ON account.id = line.account_id
          WHERE line.journal_id = general_journals.id AND NOT (
            (transaction_kind = 'asset_purchase' AND (
              (line.side = 'debit' AND account.account_class = 'asset' AND account.is_cash_account = 0)
              OR (line.side = 'credit' AND account.is_cash_account = 1)
            ))
            OR (transaction_kind IN ('owner_capital', 'owner_loan') AND (
              (line.side = 'debit' AND account.is_cash_account = 1)
              OR (line.side = 'credit' AND account.account_class =
                CASE transaction_kind WHEN 'owner_capital' THEN 'equity' ELSE 'liability' END)
            ))
            OR (transaction_kind = 'tax_payment' AND (
              (line.side = 'debit' AND account.id = 'coa-tax-payable' AND account.account_class = 'liability')
              OR (line.side = 'credit' AND account.is_cash_account = 1)
            ))
          )
        ))
        AND (
          (transaction_kind <> 'tax_payment' AND NOT EXISTS (
            SELECT 1 FROM general_journal_lines WHERE journal_id = general_journals.id
              AND account_id = 'coa-tax-payable' AND side = 'debit'
          ))
          OR (transaction_kind = 'tax_payment' AND EXISTS (
            SELECT 1 FROM tax_payment_sources AS source
            JOIN recorded_tax_liabilities AS liability ON liability.journal_id = source.liability_journal_id
              AND liability.line_number = source.liability_line_number
            WHERE source.payment_journal_id = general_journals.id
              AND liability.outstanding_minor >= (
                SELECT SUM(amount_minor) FROM general_journal_lines
                WHERE journal_id = general_journals.id AND account_id = 'coa-tax-payable' AND side = 'debit'
              )
          ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM client_journal_sources AS source
          WHERE source.journal_id = general_journals.id AND (
            (source.invoice_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM client_open_positions AS invoice WHERE invoice.journal_id = source.invoice_id
                AND invoice.kind = 'invoice' AND invoice.client_reference = source.client_reference
                AND invoice.outstanding_minor >= source.amount_minor
                AND invoice.effective_date <= general_journals.effective_date
            ))
            OR (source.advance_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM client_open_positions AS advance WHERE advance.journal_id = source.advance_id
                AND advance.kind = 'advance' AND advance.client_reference = source.client_reference
                AND advance.outstanding_minor >= source.amount_minor
                AND advance.effective_date <= general_journals.effective_date
            ))
            OR (SELECT COUNT(*) FROM general_journal_lines WHERE journal_id = source.journal_id) <> 2
            OR EXISTS (
              SELECT 1 FROM general_journal_lines AS line
              JOIN accounts AS account ON account.id = line.account_id
              WHERE line.journal_id = source.journal_id AND (
                line.amount_minor <> source.amount_minor OR NOT (
                  (source.kind = 'invoice' AND line.side = 'debit'
                    AND account.id = 'coa-accounts-receivable' AND account.account_class = 'asset' AND account.is_cash_account = 0)
                  OR (source.kind = 'invoice' AND line.side = 'credit'
                    AND account.id = 'coa-service-revenue' AND account.account_class = 'income')
                  OR (source.kind IN ('receipt', 'advance') AND line.side = 'debit' AND account.is_cash_account = 1)
                  OR (source.kind IN ('receipt', 'application') AND line.side = 'credit'
                    AND account.id = 'coa-accounts-receivable' AND account.account_class = 'asset' AND account.is_cash_account = 0)
                  OR (source.kind = 'advance' AND line.side = 'credit'
                    AND account.id = 'coa-client-advances' AND account.account_class = 'liability')
                  OR (source.kind = 'application' AND line.side = 'debit'
                    AND account.id = 'coa-client-advances' AND account.account_class = 'liability')
                )
              )
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM expense_journal_sources AS source
          LEFT JOIN expense_open_payables AS payable ON payable.journal_id = source.payable_id
          WHERE source.journal_id = general_journals.id AND (
            (source.kind = 'settlement' AND (payable.journal_id IS NULL OR payable.outstanding_minor < source.amount_minor
              OR payable.effective_date > general_journals.effective_date))
            OR (SELECT COUNT(*) FROM general_journal_lines WHERE journal_id = source.journal_id) <> 2
            OR EXISTS (
              SELECT 1 FROM general_journal_lines AS line
              JOIN accounts AS account ON account.id = line.account_id
              WHERE line.journal_id = source.journal_id AND (
                line.amount_minor <> source.amount_minor OR NOT (
                  (source.kind <> 'settlement' AND line.side = 'debit'
                    AND account.id = source.expense_account_id AND account.account_class = 'expense')
                  OR (source.kind IN ('direct', 'settlement') AND line.side = 'credit' AND account.is_cash_account = 1)
                  OR (source.kind = 'vendor_bill' AND line.side = 'credit'
                    AND account.id = 'coa-vendor-payables' AND account.account_class = 'liability')
                  OR (source.kind = 'staff_advance' AND line.side = 'credit'
                    AND account.id = 'coa-staff-reimbursements' AND account.account_class = 'liability')
                  OR (source.kind = 'settlement' AND line.side = 'debit' AND account.account_class = 'liability'
                    AND account.id = CASE payable.kind
                      WHEN 'vendor_bill' THEN 'coa-vendor-payables' WHEN 'staff_advance' THEN 'coa-staff-reimbursements'
                    END)
                )
              )
            )
          )
        )
    `).bind(actor, postingId, id, id, id),
    db.prepare(`
      UPDATE accounts SET balance_minor = CASE
        WHEN balance_minor + movement.delta > 9007199254740991 THEN -1
        ELSE balance_minor + movement.delta END
      FROM (
        SELECT line.account_id, SUM(CASE line.side WHEN 'debit' THEN line.amount_minor
          ELSE -line.amount_minor END) AS delta
        FROM general_journal_lines AS line
        JOIN general_journals AS journal ON journal.id = line.journal_id
        WHERE journal.posting_id = ?
        GROUP BY line.account_id
      ) AS movement
      WHERE accounts.id = movement.account_id AND accounts.is_cash_account = 1
    `).bind(postingId),
  ]);
  return posted.meta.changes === 1;
}

export function journalRoutes(isValidDate: (value: unknown) => value is string) {
  const routes = new Hono<{ Bindings: { DB: D1Database }; Variables: { principal: { id: string } } }>();

  routes.post("/", async (c) => {
    const body = await c.req.json().catch(() => null);
    const evidenceReference = typeof body?.evidenceReference === "string" ? body.evidenceReference.trim() : "";
    const lines: unknown = body?.lines;
    if (!isValidDate(body?.effectiveDate) || !evidenceReference || evidenceReference.length > 1000 ||
        !Array.isArray(lines) || lines.length < 2 || lines.length > 50 || !lines.every(isJournalLine)) {
      return c.json({ error: "invalid journal date, evidence, or lines" }, 400);
    }
    const debit = lines.reduce((sum, line) => sum + (line.side === "debit" ? line.amountMinor : 0), 0);
    const credit = lines.reduce((sum, line) => sum + (line.side === "credit" ? line.amountMinor : 0), 0);
    if (!Number.isSafeInteger(debit) || debit !== credit) {
      return c.json({ error: "journal debits and credits must balance" }, 400);
    }
    const { DB } = c.env;
    const accountIds = [...new Set(lines.map((line) => line.accountId))];
    const accounts = await DB.prepare(`SELECT id FROM accounts WHERE id IN (${accountIds.map(() => "?").join(", ")})`)
      .bind(...accountIds).all();
    if (accounts.results.length !== accountIds.length) return c.json({ error: "unknown journal account" }, 400);

    const id = await createJournalDraft(DB, c.get("principal").id, {
      effectiveDate: body.effectiveDate, evidenceReference, lines,
    });
    return c.json({ id, status: "draft" }, 201);
  });

  routes.get("/asset-purchases/accounts", async (c) => {
    const { results } = await c.env.DB.prepare(`
      SELECT id, name FROM accounts WHERE account_class = 'asset' AND is_cash_account = 0 ORDER BY name, id
    `).all<{ id: string; name: string }>();
    const suggested = results.find(({ id }) => id === "coa-fixed-assets");
    return c.json({ suggestedAssetAccountId: suggested?.id ?? null, accounts: results });
  });

  routes.get("/tax-liabilities", async (c) => {
    const { results } = await c.env.DB.prepare(`
      SELECT journal_id AS journalId, line_number AS lineNumber, effective_date AS effectiveDate,
        evidence_reference AS evidenceReference, outstanding_minor AS outstandingMinor
      FROM recorded_tax_liabilities WHERE outstanding_minor > 0
      ORDER BY effective_date, journal_id, line_number
    `).all();
    return c.json({ liabilities: results });
  });

  for (const [path, workflow] of [
    ["/asset-purchases", "asset"], ["/owner-funds", "owner"], ["/tax-payments", "tax"],
  ] as const) {
    routes.post(path, async (c) => {
      const body = await c.req.json().catch(() => null);
      const { effectiveDate, cashAccountId, amountMinor } = body ?? {};
      const evidenceReference = typeof body?.evidenceReference === "string" ? body.evidenceReference.trim() : "";
      if (!isValidDate(effectiveDate) || !evidenceReference || evidenceReference.length > 1000 ||
          typeof cashAccountId !== "string" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return c.json({ error: "invalid date, evidence, cash account, or amount" }, 400);
      }
      const db = c.env.DB;
      const cash = await db.prepare("SELECT id FROM accounts WHERE id = ? AND is_cash_account = 1")
        .bind(cashAccountId).first();
      if (!cash) return c.json({ error: "cash account is required" }, 400);

      let kind: TransactionKind;
      let counterpartId: string;
      let accountClass: string;
      let taxSource: TaxSource | undefined;
      if (workflow === "asset") {
        kind = "asset_purchase";
        counterpartId = body.assetAccountId ?? "coa-fixed-assets";
        accountClass = "asset";
      } else if (workflow === "owner") {
        if (body.fundingSource !== "capital" && body.fundingSource !== "loan") {
          return c.json({ error: "select the funding source shown in the source document" }, 400);
        }
        const capital = body.fundingSource === "capital";
        kind = capital ? "owner_capital" : "owner_loan";
        counterpartId = capital ? "coa-owner-capital" : "coa-owner-loan";
        accountClass = capital ? "equity" : "liability";
      } else {
        kind = "tax_payment";
        counterpartId = "coa-tax-payable";
        accountClass = "liability";
        const { journalId, lineNumber } = body.liability ?? {};
        if (typeof journalId !== "string" || !Number.isSafeInteger(lineNumber) || lineNumber < 1) {
          return c.json({ error: "select a recorded tax liability" }, 400);
        }
        const liability = await db.prepare(`
          SELECT outstanding_minor FROM recorded_tax_liabilities WHERE journal_id = ? AND line_number = ?
        `).bind(journalId, lineNumber).first<{ outstanding_minor: number }>();
        if (!liability || liability.outstanding_minor < amountMinor) {
          return c.json({ error: "tax liability is unavailable or has insufficient outstanding balance" }, 409);
        }
        taxSource = { journalId, lineNumber };
      }
      if (typeof counterpartId !== "string" || !await db.prepare(`
        SELECT id FROM accounts WHERE id = ? AND account_class = ? AND is_cash_account = 0
      `).bind(counterpartId, accountClass).first()) {
        return c.json({ error: "select an account of the required class" }, 400);
      }
      const [debit, credit] = workflow === "owner"
        ? [cashAccountId, counterpartId]
        : [counterpartId, cashAccountId];
      const id = await createJournalDraft(db, c.get("principal").id, {
        effectiveDate, evidenceReference, kind, taxSource,
        lines: [
          { accountId: debit, side: "debit", amountMinor },
          { accountId: credit, side: "credit", amountMinor },
        ],
      });
      return c.json({ id, status: "draft" }, 201);
    });
  }

  routes.post("/:id/review", async (c) => {
    const result = await c.env.DB.prepare(`
      UPDATE general_journals SET status = 'reviewed', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'draft'
    `).bind(c.get("principal").id, c.req.param("id")).run();
    return result.meta.changes ? c.json({ status: "reviewed" }) : c.json({ error: "journal is not reviewable" }, 409);
  });

  routes.post("/:id/post", async (c) => {
    try {
      if (await postReviewedJournal(c.env.DB, c.req.param("id"), c.get("principal").id)) {
        return c.json({ status: "posted" });
      }
    } catch {
      return c.json({ error: "journal posting failed" }, 409);
    }
    return c.json({ error: "journal is not postable" }, 409);
  });

  routes.get("/:id", async (c) => {
    const id = c.req.param("id");
    const journal = await c.env.DB.prepare(`
      SELECT id, status, transaction_kind AS transactionKind, effective_date AS effectiveDate, evidence_reference AS evidenceReference,
        created_by AS createdBy, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt,
        posted_by AS postedBy, posted_at AS postedAt
      FROM general_journals WHERE id = ?
    `).bind(id).first();
    if (!journal) return c.json({ error: "journal not found" }, 404);
    const lines = await c.env.DB.prepare(`
      SELECT account_id AS accountId, side, amount_minor AS amountMinor
      FROM general_journal_lines WHERE journal_id = ? ORDER BY line_number
    `).bind(id).all<JournalLine>();
    const liability = await c.env.DB.prepare(`
      SELECT liability_journal_id AS journalId, liability_line_number AS lineNumber
      FROM tax_payment_sources WHERE payment_journal_id = ?
    `).bind(id).first<TaxSource>();
    const clientSource = await c.env.DB.prepare(`
      SELECT kind, client_reference AS clientReference, project_id AS projectId,
        invoice_id AS invoiceId, advance_id AS advanceId, amount_minor AS amountMinor
      FROM client_journal_sources WHERE journal_id = ?
    `).bind(id).first<ClientSource>();
    const expenseSource = await c.env.DB.prepare(`
      SELECT kind, category, counterparty_reference AS counterpartyReference, project_id AS projectId,
        payable_id AS payableId, expense_account_id AS expenseAccountId, amount_minor AS amountMinor
      FROM expense_journal_sources WHERE journal_id = ?
    `).bind(id).first<ExpenseSource>();
    return c.json({ journal: { ...journal, lines: lines.results, ...(clientSource ? { clientSource } : {}), ...(expenseSource ? { expenseSource } : {}), ...(liability ? { liability } : {}) } });
  });

  return routes;
}
