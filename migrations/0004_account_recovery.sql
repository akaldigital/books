CREATE TABLE books_account_recoveries (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  requested_by TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  previous_email TEXT NOT NULL,
  new_email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  email_verified_at INTEGER,
  consumed_at INTEGER,
  consumed_by TEXT,
  revoked_at INTEGER
);
CREATE INDEX books_account_recoveries_user_idx ON books_account_recoveries(user_id, created_at);
CREATE UNIQUE INDEX books_account_recoveries_pending_user_uq ON books_account_recoveries(user_id) WHERE consumed_at IS NULL AND revoked_at IS NULL;
