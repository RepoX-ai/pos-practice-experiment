CREATE TABLE telegram_report_requests (
  id INTEGER PRIMARY KEY,
  update_id INTEGER NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  command TEXT NOT NULL,
  authorized INTEGER NOT NULL CHECK (authorized IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('received', 'delivered', 'failed', 'unauthorized', 'ignored')),
  message_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX idx_telegram_report_requests_created ON telegram_report_requests(created_at DESC);
