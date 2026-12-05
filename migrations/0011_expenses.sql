INSERT INTO accounts (id, name, account_class, is_cash_account) VALUES
  ('coa-subscriptions', 'Beban Langganan', 'expense', 0),
  ('coa-honoraria', 'Beban Honor', 'expense', 0)
ON CONFLICT(id) DO NOTHING;

CREATE TABLE expense_journal_sources (
  journal_id TEXT PRIMARY KEY NOT NULL REFERENCES general_journals(id),
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'vendor_bill', 'staff_advance', 'settlement')),
  category TEXT,
  counterparty_reference TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  payable_id TEXT REFERENCES expense_journal_sources(journal_id),
  expense_account_id TEXT REFERENCES accounts(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  CHECK (
    (kind = 'settlement' AND payable_id IS NOT NULL AND expense_account_id IS NULL)
    OR (kind <> 'settlement' AND payable_id IS NULL AND expense_account_id IS NOT NULL)
  )
);

CREATE INDEX expense_journal_payable_idx ON expense_journal_sources(payable_id);

CREATE VIEW expense_open_payables AS
SELECT source.journal_id, source.kind, source.counterparty_reference, source.project_id,
  journal.effective_date, journal.evidence_reference, source.amount_minor,
  source.amount_minor - COALESCE((
    SELECT SUM(payment.amount_minor) FROM expense_journal_sources AS payment
    JOIN general_journals AS posted ON posted.id = payment.journal_id AND posted.status = 'posted'
    WHERE payment.payable_id = source.journal_id
  ), 0) AS outstanding_minor
FROM expense_journal_sources AS source
JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
WHERE source.kind IN ('vendor_bill', 'staff_advance');
