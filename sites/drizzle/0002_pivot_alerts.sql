CREATE TABLE alert_log (
  user_id TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (user_id, alert_key)
);
--> statement-breakpoint
CREATE TABLE pivot_turnover (
  asset_id TEXT NOT NULL,
  us_date TEXT NOT NULL,
  source TEXT NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  minutes TEXT NOT NULL,
  base TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (asset_id, us_date)
);
