CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('waiting_start', 'in_progress', 'completed', 'cancelled')),
  status_changed_at INTEGER NOT NULL,
  initial_target_date TEXT NOT NULL,
  current_target_date TEXT NOT NULL,
  cancellation_reason TEXT,
  created_by TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (status = 'cancelled' AND length(trim(cancellation_reason)) > 0) OR
    (status != 'cancelled' AND cancellation_reason IS NULL)
  )
);

CREATE TABLE project_assignments (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  pic_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  assigned_by TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  assigned_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX project_assignments_current_uq ON project_assignments(project_id) WHERE ended_at IS NULL;
CREATE INDEX project_assignments_pic_idx ON project_assignments(pic_user_id, ended_at);

CREATE TABLE project_status_history (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  from_status TEXT CHECK (from_status IN ('waiting_start', 'in_progress', 'completed', 'cancelled')),
  to_status TEXT NOT NULL CHECK (to_status IN ('waiting_start', 'in_progress', 'completed', 'cancelled')),
  changed_by TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  changed_at INTEGER NOT NULL,
  reason TEXT,
  CHECK (to_status != 'cancelled' OR length(trim(reason)) > 0)
);
