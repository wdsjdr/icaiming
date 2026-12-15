ALTER TABLE subscribers ADD COLUMN expires_at TEXT;
ALTER TABLE subscribers ADD COLUMN confirmed_at TEXT;
ALTER TABLE subscribers ADD COLUMN renewed_at TEXT;
ALTER TABLE subscribers ADD COLUMN reminder_3d_at TEXT;
ALTER TABLE subscribers ADD COLUMN reminder_1d_at TEXT;

UPDATE subscribers
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days'),
    confirmed_at = COALESCE(confirmed_at, updated_at)
WHERE status = 'active' AND expires_at IS NULL;

CREATE TABLE subscription_reservations (
  email TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_subscribers_expires ON subscribers(expires_at);
CREATE INDEX idx_reservations_expires ON subscription_reservations(expires_at);
