CREATE TABLE telegram_report_runs (
  id INTEGER PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE,
  report_type TEXT NOT NULL CHECK (report_type IN ('daily', 'weekly', 'low_stock', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'retry_wait', 'delivered', 'failed', 'uncertain')),
  report_text TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  delivered_parts INTEGER NOT NULL DEFAULT 0,
  total_parts INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at TEXT NOT NULL,
  next_attempt_at TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);
CREATE INDEX idx_telegram_runs_due ON telegram_report_runs(status, next_attempt_at, due_at);
CREATE INDEX idx_telegram_runs_created ON telegram_report_runs(created_at DESC);

CREATE TABLE telegram_low_stock_incidents (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  item_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  quantity_at_alert REAL NOT NULL,
  minimum_at_alert REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  opened_at TEXT NOT NULL,
  resolved_at TEXT,
  alert_run_id INTEGER REFERENCES telegram_report_runs(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX idx_telegram_low_stock_open ON telegram_low_stock_incidents(item_id) WHERE status='open';
CREATE INDEX idx_telegram_low_stock_incidents_date ON telegram_low_stock_incidents(opened_at DESC);
