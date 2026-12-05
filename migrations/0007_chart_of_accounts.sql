ALTER TABLE accounts
ADD COLUMN account_class TEXT NOT NULL DEFAULT 'asset'
CHECK (account_class IN ('asset', 'liability', 'equity', 'income', 'expense'));

ALTER TABLE accounts
ADD COLUMN is_cash_account INTEGER NOT NULL DEFAULT 0
CHECK (is_cash_account IN (0, 1));

UPDATE accounts SET is_cash_account = 1;

INSERT OR IGNORE INTO accounts (id, name, balance_minor, opening_balance_minor, account_class, is_cash_account) VALUES
  ('coa-accounts-receivable', 'Piutang Klien', 0, 0, 'asset', 0),
  ('coa-client-advances', 'Uang Muka Klien', 0, 0, 'liability', 0),
  ('coa-vendor-payables', 'Utang Vendor', 0, 0, 'liability', 0),
  ('coa-staff-reimbursements', 'Utang Talangan Staf', 0, 0, 'liability', 0),
  ('coa-owner-capital', 'Modal Pemilik', 0, 0, 'equity', 0),
  ('coa-owner-loan', 'Pinjaman Pemilik', 0, 0, 'liability', 0),
  ('coa-tax-payable', 'Utang Pajak', 0, 0, 'liability', 0),
  ('coa-service-revenue', 'Pendapatan Jasa', 0, 0, 'income', 0),
  ('coa-other-income', 'Penghasilan Nonproyek', 0, 0, 'income', 0),
  ('coa-operating-expense', 'Beban Operasional', 0, 0, 'expense', 0),
  ('coa-fixed-assets', 'Aset Tetap', 0, 0, 'asset', 0);
