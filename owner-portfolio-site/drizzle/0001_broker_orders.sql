CREATE TABLE broker_orders (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  market TEXT NOT NULL,
  side TEXT NOT NULL,
  symbol TEXT NOT NULL,
  exchange TEXT,
  qty INTEGER NOT NULL,
  price REAL NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  warn_ack INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  result_code TEXT,
  result_message TEXT,
  order_no TEXT,
  sent_at INTEGER
);
--> statement-breakpoint
CREATE INDEX broker_orders_fingerprint ON broker_orders(fingerprint, sent_at);
