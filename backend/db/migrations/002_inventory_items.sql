CREATE TABLE inventory_items (
  id INTEGER PRIMARY KEY,
  product_id INTEGER UNIQUE REFERENCES products(id) ON DELETE RESTRICT,
  item_type TEXT NOT NULL CHECK (item_type IN ('raw_ingredient', 'finished_product')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  category TEXT NOT NULL DEFAULT 'Other ingredients',
  unit TEXT NOT NULL DEFAULT 'pcs',
  quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  minimum_quantity REAL NOT NULL DEFAULT 0 CHECK (minimum_quantity >= 0),
  cost_per_unit INTEGER CHECK (cost_per_unit IS NULL OR cost_per_unit >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE inventory_item_movements (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  item_name TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('raw_ingredient', 'finished_product')),
  unit TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('opening', 'stock_in', 'stock_out', 'purchase', 'waste', 'sale', 'refund', 'adjustment')),
  quantity_change REAL NOT NULL CHECK (quantity_change != 0),
  resulting_quantity REAL NOT NULL CHECK (resulting_quantity >= 0),
  reason TEXT NOT NULL,
  responsible_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  unit_cost INTEGER CHECK (unit_cost IS NULL OR unit_cost >= 0),
  reference_type TEXT,
  reference_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_inventory_items_type_name ON inventory_items(item_type, active, name);
CREATE INDEX idx_inventory_item_movements_item ON inventory_item_movements(item_id, id DESC);
CREATE INDEX idx_inventory_item_movements_created ON inventory_item_movements(created_at DESC);
INSERT INTO inventory_items (product_id, item_type, name, category, unit, quantity, minimum_quantity, created_at, updated_at)
SELECT p.id, 'finished_product', p.name, p.category, 'pcs', i.quantity, 5, p.created_at, i.updated_at
FROM products p JOIN inventory i ON i.product_id = p.id;
