CREATE TABLE general_journals (
  id TEXT PRIMARY KEY NOT NULL,
  effective_date TEXT NOT NULL,
  evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
  created_by TEXT NOT NULL REFERENCES user(id),
  reviewed_by TEXT REFERENCES user(id),
  reviewed_at TEXT,
  posted_by TEXT REFERENCES user(id),
  posted_at TEXT,
  posting_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'posted'))
);

CREATE TABLE general_journal_lines (
  journal_id TEXT NOT NULL REFERENCES general_journals(id),
  line_number INTEGER NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (journal_id, line_number)
);

CREATE INDEX general_journal_lines_account_idx ON general_journal_lines(account_id);

CREATE VIEW posted_general_journal_lines AS
SELECT journal.id AS journal_id, journal.effective_date, journal.evidence_reference,
  line.line_number, line.account_id, line.side, line.amount_minor
FROM general_journals AS journal
JOIN general_journal_lines AS line ON line.journal_id = journal.id
WHERE journal.status = 'posted';
