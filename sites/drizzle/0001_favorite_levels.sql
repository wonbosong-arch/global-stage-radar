CREATE TABLE favorite_levels (
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  pivot REAL NOT NULL,
  stop REAL,
  pivot_date TEXT,
  stop_date TEXT,
  pivot_kind TEXT NOT NULL,
  stop_kind TEXT,
  ref_date TEXT NOT NULL,
  ref_close REAL NOT NULL,
  confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, asset_id)
);
