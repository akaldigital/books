CREATE TABLE project_deliverable_scopes (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT UNIQUE NOT NULL REFERENCES projects(id),
  evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
  recorded_by TEXT NOT NULL REFERENCES user(id),
  recorded_at INTEGER NOT NULL
);

CREATE TABLE project_deliverables (
  id TEXT PRIMARY KEY NOT NULL,
  scope_id TEXT NOT NULL REFERENCES project_deliverable_scopes(id),
  position INTEGER NOT NULL CHECK (position >= 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  UNIQUE (scope_id, position)
);

CREATE TABLE project_deliverable_acceptances (
  deliverable_id TEXT PRIMARY KEY NOT NULL REFERENCES project_deliverables(id),
  accepted_on TEXT NOT NULL,
  evidence_reference TEXT NOT NULL CHECK (length(trim(evidence_reference)) > 0),
  recorded_by TEXT NOT NULL REFERENCES user(id),
  recorded_at INTEGER NOT NULL
);
