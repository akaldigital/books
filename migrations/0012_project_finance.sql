CREATE TABLE project_contract_values (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
  recorded_by TEXT NOT NULL REFERENCES user(id),
  recorded_at INTEGER NOT NULL
);

CREATE TABLE shared_project_costs (
  journal_id TEXT PRIMARY KEY NOT NULL REFERENCES expense_journal_sources(journal_id),
  basis TEXT NOT NULL CHECK (length(trim(basis)) > 0),
  recorded_by TEXT NOT NULL REFERENCES user(id),
  recorded_at INTEGER NOT NULL
);

CREATE TABLE shared_project_cost_shares (
  journal_id TEXT NOT NULL REFERENCES shared_project_costs(journal_id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (journal_id, project_id)
);

CREATE INDEX shared_project_cost_project_idx ON shared_project_cost_shares(project_id);
CREATE INDEX client_journal_project_idx ON client_journal_sources(project_id);
CREATE INDEX expense_journal_project_idx ON expense_journal_sources(project_id);

CREATE VIEW project_financial_sources AS
SELECT source.project_id, source.journal_id, source.kind, source.amount_minor,
  journal.effective_date, journal.evidence_reference, NULL AS allocation_basis
FROM client_journal_sources AS source
JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
WHERE source.project_id IS NOT NULL AND source.kind IN ('invoice', 'receipt', 'application')
UNION ALL
SELECT source.project_id, source.journal_id, 'direct_cost', source.amount_minor,
  journal.effective_date, journal.evidence_reference, NULL
FROM expense_journal_sources AS source
JOIN general_journals AS journal ON journal.id = source.journal_id AND journal.status = 'posted'
WHERE source.project_id IS NOT NULL AND source.kind <> 'settlement'
UNION ALL
SELECT share.project_id, share.journal_id, 'shared_cost', share.amount_minor,
  journal.effective_date, journal.evidence_reference, allocation.basis
FROM shared_project_cost_shares AS share
JOIN shared_project_costs AS allocation ON allocation.journal_id = share.journal_id
JOIN general_journals AS journal ON journal.id = share.journal_id AND journal.status = 'posted';

CREATE VIEW project_financial_totals AS
SELECT project_id,
  SUM(CASE WHEN kind = 'invoice' THEN amount_minor ELSE 0 END) AS billed_minor,
  SUM(CASE WHEN kind IN ('receipt', 'application') THEN amount_minor ELSE 0 END) AS payments_minor,
  SUM(CASE WHEN kind IN ('direct_cost', 'shared_cost') THEN amount_minor ELSE 0 END) AS costs_minor
FROM project_financial_sources
GROUP BY project_id;
