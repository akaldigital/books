CREATE TABLE books_members (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  invited_by TEXT REFERENCES user(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT REFERENCES user(id) ON DELETE RESTRICT
);

CREATE TABLE books_member_roles (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES books_members(user_id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('leader', 'bookkeeper', 'pic')),
  granted_by TEXT REFERENCES user(id) ON DELETE RESTRICT,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT REFERENCES user(id) ON DELETE RESTRICT
);
CREATE INDEX books_member_roles_active_idx ON books_member_roles(user_id, role) WHERE revoked_at IS NULL;

CREATE TABLE books_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  roles_json TEXT NOT NULL,
  invited_by TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  accepted_user_id TEXT,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX books_invitations_pending_email_uq ON books_invitations(lower(email)) WHERE consumed_at IS NULL AND revoked_at IS NULL;
