-- Latest copy of the POS data from each browser that runs the POS page.
-- pos-sync.js in the frontend sends it; the Telegram bot reads the newest one.
CREATE TABLE pos_sync_sources (
  source_id TEXT PRIMARY KEY,          -- random id the browser picked for itself
  origin TEXT NOT NULL,                -- "null" = index.html opened from disk
  changed_at TEXT NOT NULL,            -- when that browser last saw its POS data change (ISO, UTC)
  received_at TEXT NOT NULL,           -- when the backend last received it (ISO, UTC)
  snapshot_json TEXT NOT NULL          -- products, stock, sales, ingredients, expenses, waste, purchase orders
);
CREATE INDEX idx_pos_sync_sources_changed ON pos_sync_sources(changed_at DESC, received_at DESC);
