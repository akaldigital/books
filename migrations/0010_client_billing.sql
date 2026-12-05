CREATE TABLE client_journal_sources (
  journal_id TEXT PRIMARY KEY NOT NULL REFERENCES general_journals(id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'receipt', 'advance', 'application')),
  client_reference TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  invoice_id TEXT REFERENCES client_journal_sources(journal_id),
  advance_id TEXT REFERENCES client_journal_sources(journal_id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  CHECK (
    (kind IN ('invoice', 'advance') AND invoice_id IS NULL AND advance_id IS NULL)
    OR (kind = 'receipt' AND invoice_id IS NOT NULL AND advance_id IS NULL)
    OR (kind = 'application' AND invoice_id IS NOT NULL AND advance_id IS NOT NULL)
  )
);

CREATE INDEX client_journal_invoice_idx ON client_journal_sources(invoice_id);
CREATE INDEX client_journal_advance_idx ON client_journal_sources(advance_id);
CREATE INDEX client_journal_client_idx ON client_journal_sources(client_reference, kind);

CREATE VIEW client_open_positions AS
SELECT source.journal_id, source.kind, source.client_reference, source.project_id,
  journal.effective_date, journal.evidence_reference, source.amount_minor,
  source.amount_minor - COALESCE((
    SELECT SUM(allocation.amount_minor)
    FROM client_journal_sources AS allocation
    JOIN general_journals AS posted ON posted.id = allocation.journal_id AND posted.status = 'posted'
    WHERE (source.kind = 'invoice' AND allocation.invoice_id = source.journal_id)
      OR (source.kind = 'advance' AND allocation.advance_id = source.journal_id)
  ), 0) AS outstanding_minor
FROM client_journal_sources AS source
JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
WHERE source.kind IN ('invoice', 'advance');
