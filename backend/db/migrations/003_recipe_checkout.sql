CREATE TABLE product_recipes (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  quantity_per_product REAL NOT NULL CHECK (quantity_per_product > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (product_id, inventory_item_id)
);
CREATE INDEX idx_product_recipes_inventory_item ON product_recipes(inventory_item_id);
ALTER TABLE sales ADD COLUMN idempotency_key TEXT;
ALTER TABLE sales ADD COLUMN request_hash TEXT;
CREATE UNIQUE INDEX idx_sales_idempotency_key ON sales(idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE sale_items ADD COLUMN unit_cogs INTEGER NOT NULL DEFAULT 0 CHECK (unit_cogs >= 0);
ALTER TABLE sale_items ADD COLUMN cogs_total INTEGER NOT NULL DEFAULT 0 CHECK (cogs_total >= 0);
ALTER TABLE sale_items ADD COLUMN cogs_known INTEGER NOT NULL DEFAULT 0 CHECK (cogs_known IN (0, 1));
ALTER TABLE sale_items ADD COLUMN recipe_snapshot TEXT NOT NULL DEFAULT '[]';
