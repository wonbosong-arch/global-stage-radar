CREATE TABLE owner_portfolio (
  user_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE TABLE owner_identity_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  result TEXT NOT NULL CHECK (result IN ('pass', 'fail')),
  checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
