CREATE TABLE owner_portfolio (
  user_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE TABLE gsr_watch_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT,
  success_at TEXT,
  attempt_at TEXT NOT NULL,
  error TEXT
);
