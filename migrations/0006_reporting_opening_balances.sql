ALTER TABLE accounts
ADD COLUMN opening_balance_minor INTEGER NOT NULL DEFAULT 0 CHECK (opening_balance_minor >= 0);

UPDATE accounts
SET opening_balance_minor = balance_minor - COALESCE((
  SELECT SUM(CASE journal_entries.side WHEN 'debit' THEN journal_entries.amount_minor ELSE -journal_entries.amount_minor END)
  FROM journal_entries
  JOIN transfers ON transfers.id = journal_entries.transfer_id AND transfers.status = 'posted'
  WHERE journal_entries.account_id = accounts.id
), 0);
