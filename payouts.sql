-- Add to hayat_schema.sql: every payment sent OUT of the app wallet.
CREATE TABLE payouts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  order_id      UUID REFERENCES orders(id),
  amount_pi     NUMERIC(18,7) NOT NULL CHECK (amount_pi > 0),
  reason        TEXT NOT NULL,                 -- 'refund', 'merchant earnings', ...
  pi_payment_id TEXT UNIQUE,
  txid          TEXT,
  state         TEXT NOT NULL DEFAULT 'created' CHECK (state IN ('created','submitted','completed','failed')),
  requested_by  UUID NOT NULL REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
