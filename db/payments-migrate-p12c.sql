-- Apply once to an existing P12b payments database; existing balances are retained.
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS closed boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS charges (
    request_id text PRIMARY KEY,
    reservation_id text NOT NULL,
    guest_email text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('charge', 'declined', 'refund', 'void')),
    amount numeric(10, 2) NOT NULL CHECK (amount >= 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
