CREATE TABLE favorites (
  user_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, asset_id)
);
