-- users and sessions belong to the Appraze API; these two tables are added beside them.
CREATE TABLE IF NOT EXISTS entitlements (
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,          -- 'play', 'microsoft', 'stripe', 'manual'
  plan TEXT NOT NULL,
  expires_at INTEGER NOT NULL,   -- ms; a refund or revocation sets this to the past
  purchase_ref TEXT NOT NULL UNIQUE, -- hash of the store token: one purchase serves one account
  PRIMARY KEY (user_id, source)
);
CREATE TABLE IF NOT EXISTS ai_usage (
  user_id TEXT NOT NULL,
  month TEXT NOT NULL,
  request_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('held', 'done')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, month, request_key)
);
