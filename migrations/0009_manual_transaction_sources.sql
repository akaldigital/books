ALTER TABLE general_journals ADD COLUMN transaction_kind TEXT NOT NULL DEFAULT 'manual'
  CHECK (transaction_kind IN ('manual', 'asset_purchase', 'owner_capital', 'owner_loan', 'tax_payment'));

CREATE TABLE tax_payment_sources (
  payment_journal_id TEXT PRIMARY KEY REFERENCES general_journals(id),
  liability_journal_id TEXT NOT NULL,
  liability_line_number INTEGER NOT NULL,
  FOREIGN KEY (liability_journal_id, liability_line_number)
    REFERENCES general_journal_lines(journal_id, line_number)
);

CREATE INDEX tax_payment_sources_liability_idx
  ON tax_payment_sources(liability_journal_id, liability_line_number);

CREATE VIEW recorded_tax_liabilities AS
SELECT item.journal_id, item.line_number, item.effective_date,
  item.evidence_reference, item.amount_minor,
  item.amount_minor - COALESCE((
    SELECT SUM(payment.amount_minor)
    FROM tax_payment_sources AS source
    JOIN posted_general_journal_lines AS payment ON payment.journal_id = source.payment_journal_id
    WHERE source.liability_journal_id = item.journal_id
      AND source.liability_line_number = item.line_number
      AND payment.account_id = item.account_id AND payment.side = 'debit'
  ), 0) AS outstanding_minor
FROM posted_general_journal_lines AS item
JOIN accounts ON accounts.id = item.account_id
WHERE item.account_id = 'coa-tax-payable' AND item.side = 'credit'
  AND accounts.account_class = 'liability';
