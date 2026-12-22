-- The Site applies the same table through drizzle/0002_meritz_orders.sql.
CREATE TABLE IF NOT EXISTS meritz_order_intents (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, execution_key TEXT NOT NULL,
  expires INTEGER NOT NULL, attempted_at INTEGER, request_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','pending','accepted','unknown','rejected','blocked','confirmation_required','not_found')),
  broker_order_id TEXT, broker_row TEXT, message TEXT, UNIQUE(owner,execution_key)
);
