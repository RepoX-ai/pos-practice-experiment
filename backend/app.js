const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const { createAiRouter } = require("./ai/router");
const { createTelegramReportsRouter } = require("./telegram/router");
const { createPosSyncRouter } = require("./pos-sync/router");

const MAX_MONEY = 1000000000000;
const MAX_QUANTITY = 1000000;

function apiError(status, code, message, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}
function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    }));
    throw apiError(400, "VALIDATION_ERROR", "Request validation failed.", details);
  }
  return result.data;
}
function requireId(value, label) {
  const result = z.coerce.number().int().positive().safeParse(value);
  if (!result.success) throw apiError(400, "VALIDATION_ERROR", "Invalid " + label + ".");
  return result.data;
}
function safeEqual(first, second) {
  const left = Buffer.from(String(first || ""));
  const right = Buffer.from(String(second || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function publicUser(row) {
  return { id: row.id, name: row.name, email: row.email, role: row.role };
}

function createApp(options) {
  const db = options.db;
  const config = options.config;
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  // The POS page sends its browser data here (pos-sync.js). Mounted before the
  // 64 kb JSON parser below, because a full POS snapshot can be larger.
  app.use("/api/pos-sync", createPosSyncRouter({ db, config }));
  app.use(express.json({ limit: "64kb" }));

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({
      error: { code: "RATE_LIMITED", message: "Too many login attempts. Try again later." },
    }),
  });

  app.get("/api/health", (req, res, next) => {
    try {
      const result = db.prepare("SELECT 1 AS ok").get();
      res.json({ data: { status: "ok", database: result.ok === 1 ? "connected" : "error" } });
    } catch (error) {
      next(apiError(503, "DATABASE_UNAVAILABLE", "Database is unavailable."));
    }
  });

  const bootstrapSchema = z.object({
    bootstrapToken: z.string().min(1),
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(254),
    password: z.string().min(12).max(200),
  }).strict();
  app.post("/api/auth/bootstrap", async (req, res, next) => {
    try {
      const input = parse(bootstrapSchema, req.body);
      if (!safeEqual(input.bootstrapToken, config.adminBootstrapToken)) {
        throw apiError(401, "INVALID_BOOTSTRAP_TOKEN", "Bootstrap token is invalid.");
      }
      if (db.prepare("SELECT COUNT(*) AS count FROM users").get().count > 0) {
        throw apiError(409, "BOOTSTRAP_COMPLETE", "Initial owner account has already been created.");
      }
      const passwordHash = await bcrypt.hash(input.password, 12);
      const user = db.transaction(() => {
        if (db.prepare("SELECT COUNT(*) AS count FROM users").get().count > 0) {
          throw apiError(409, "BOOTSTRAP_COMPLETE", "Initial owner account has already been created.");
        }
        const result = db.prepare(
          "INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'owner', ?)"
        ).run(input.name, input.email.toLowerCase(), passwordHash, new Date().toISOString());
        return db.prepare("SELECT id, name, email, role FROM users WHERE id = ?")
          .get(Number(result.lastInsertRowid));
      })();
      const token = jwt.sign({ sub: String(user.id), role: user.role }, config.jwtSecret, {
        algorithm: "HS256", expiresIn: "8h",
      });
      res.status(201).json({ data: { user: publicUser(user), token } });
    } catch (error) { next(error); }
  });

  const loginSchema = z.object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(200),
  }).strict();
  app.post("/api/auth/login", loginLimiter, async (req, res, next) => {
    try {
      const input = parse(loginSchema, req.body);
      const user = db.prepare("SELECT * FROM users WHERE email = ? AND active = 1")
        .get(input.email.toLowerCase());
      const matches = user ? await bcrypt.compare(input.password, user.password_hash) : false;
      if (!matches) throw apiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
      const token = jwt.sign({ sub: String(user.id), role: user.role }, config.jwtSecret, {
        algorithm: "HS256", expiresIn: "8h",
      });
      res.json({ data: { user: publicUser(user), token } });
    } catch (error) { next(error); }
  });

  function authenticate(req, res, next) {
    const header = req.get("authorization") || "";
    if (!header.startsWith("Bearer ")) {
      return next(apiError(401, "AUTHENTICATION_REQUIRED", "A bearer token is required."));
    }
    try {
      const claims = jwt.verify(header.slice(7), config.jwtSecret, { algorithms: ["HS256"] });
      const user = db.prepare("SELECT id, name, email, role FROM users WHERE id = ? AND active = 1")
        .get(Number(claims.sub));
      if (!user) throw apiError(401, "INVALID_TOKEN", "The account for this token is unavailable.");
      req.user = user;
      next();
    } catch (error) {
      if (error.status) return next(error);
      return next(apiError(401, "INVALID_TOKEN", "Bearer token is invalid or expired."));
    }
  }
  function allowRoles() {
    const allowed = Array.from(arguments);
    return (req, res, next) => {
      if (!req.user || !allowed.includes(req.user.role)) {
        return next(apiError(403, "FORBIDDEN", "Your role cannot perform this operation."));
      }
      next();
    };
  }

  app.use("/api/ai", createAiRouter({
    db, config, authenticate, allowRoles, provider: options.aiProvider || null,
  }));
  if (options.telegramReports) {
    app.use("/api/telegram/reports", createTelegramReportsRouter({ reports: options.telegramReports, authenticate, allowRoles }));
  }
  function runBackground(task) {
    Promise.resolve().then(task).catch(() => { /* Report failures never fail a POS operation. */ });
  }

  const productCreateSchema = z.object({
    name: z.string().trim().min(1).max(120),
    category: z.string().trim().min(1).max(80),
    price: z.number().int().min(0).max(MAX_MONEY),
  }).strict();
  const productPatchSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    category: z.string().trim().min(1).max(80).optional(),
    price: z.number().int().min(0).max(MAX_MONEY).optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required.");

  function productView(id) {
    return db.prepare(
      "SELECT p.id, p.name, p.category, p.price, p.active, p.created_at AS createdAt, " +
      "p.updated_at AS updatedAt, i.quantity AS stock " +
      "FROM products p JOIN inventory i ON i.product_id = p.id WHERE p.id = ?"
    ).get(id);
  }
  app.get("/api/products", authenticate, (req, res) => {
    const rows = db.prepare(
      "SELECT p.id, p.name, p.category, p.price, p.active, p.created_at AS createdAt, " +
      "p.updated_at AS updatedAt, i.quantity AS stock " +
      "FROM products p JOIN inventory i ON i.product_id = p.id WHERE p.active = 1 ORDER BY p.name"
    ).all();
    res.json({ data: rows });
  });
  app.post("/api/products", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const input = parse(productCreateSchema, req.body);
      const now = new Date().toISOString();
      const product = db.transaction(() => {
        const result = db.prepare(
          "INSERT INTO products (name, category, price, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        ).run(input.name, input.category, input.price, now, now);
        const id = Number(result.lastInsertRowid);
        db.prepare("INSERT INTO inventory (product_id, quantity, updated_at) VALUES (?, 0, ?)").run(id, now);
        db.prepare("INSERT INTO inventory_items (product_id, item_type, name, category, unit, quantity, minimum_quantity, created_at, updated_at) VALUES (?, 'finished_product', ?, ?, 'pcs', 0, 5, ?, ?)").run(id, input.name, input.category, now, now);
        return productView(id);
      })();
      res.status(201).json({ data: product });
    } catch (error) { next(error); }
  });
  app.patch("/api/products/:id", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const id = requireId(req.params.id, "product id");
      const input = parse(productPatchSchema, req.body);
      if (!productView(id)) throw apiError(404, "PRODUCT_NOT_FOUND", "Product was not found.");
      const columns = Object.keys(input);
      const assignments = columns.map((column) => column + " = ?");
      assignments.push("updated_at = ?");
      const values = columns.map((column) => input[column]);
      values.push(new Date().toISOString(), id);
      db.prepare("UPDATE products SET " + assignments.join(", ") + " WHERE id = ?").run(...values);
      res.json({ data: productView(id) });
    } catch (error) { next(error); }
  });

  app.get("/api/inventory", authenticate, (req, res) => {
    const rows = db.prepare(
      "SELECT p.id AS productId, p.name, p.category, i.quantity, i.updated_at AS updatedAt " +
      "FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.active = 1 ORDER BY p.name"
    ).all();
    res.json({ data: rows });
  });

  const movementSchema = z.object({
    type: z.enum(["restock", "manual_adjustment"]),
    quantityChange: z.number().int().min(-MAX_QUANTITY).max(MAX_QUANTITY).refine((value) => value !== 0),
    reason: z.string().trim().min(2).max(250),
  }).strict();
  app.post("/api/inventory/:productId/movements", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const productId = requireId(req.params.productId, "product id");
      const input = parse(movementSchema, req.body);
      if (input.type === "restock" && input.quantityChange < 1) {
        throw apiError(400, "VALIDATION_ERROR", "A restock quantity must be positive.");
      }
      const product = db.prepare("SELECT id, name FROM products WHERE id = ? AND active = 1").get(productId);
      if (!product) throw apiError(404, "PRODUCT_NOT_FOUND", "Active product was not found.");
      const now = new Date().toISOString();
      const movement = db.transaction(() => {
        const current = db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(productId);
        const resulting = current.quantity + input.quantityChange;
        if (resulting < 0) throw apiError(409, "INSUFFICIENT_STOCK", "Stock cannot be reduced below zero.", {
          available: current.quantity, requestedChange: input.quantityChange,
        });
        db.prepare("UPDATE inventory SET quantity = ?, updated_at = ? WHERE product_id = ?")
          .run(resulting, now, productId);
        db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE product_id = ?")
          .run(resulting, now, productId);
        const inserted = db.prepare(
          "INSERT INTO stock_movements " +
          "(product_id, product_name, type, quantity_change, resulting_quantity, reason, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(productId, product.name, input.type, input.quantityChange, resulting, input.reason, now);
        const item = db.prepare("SELECT id, item_type, unit FROM inventory_items WHERE product_id = ?").get(productId);
        if (item) db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .run(item.id, product.name, item.item_type, item.unit, input.type === "restock" ? "stock_in" : "adjustment", input.quantityChange, resulting, input.reason, req.user.id, now);
        return db.prepare("SELECT * FROM stock_movements WHERE id = ?").get(Number(inserted.lastInsertRowid));
      })();
      res.status(201).json({ data: movement });
      runBackground(() => {
        const item = db.prepare("SELECT id FROM inventory_items WHERE product_id=? AND active=1").get(movement.product_id);
        if (item) return options.telegramReports?.inventoryChanged({ itemId: item.id, previousQuantity: movement.resulting_quantity - input.quantityChange, quantity: movement.resulting_quantity });
      });
    } catch (error) { next(error); }
  });
  app.get("/api/stock-movements", authenticate, (req, res, next) => {
    try {
      const query = parse(z.object({
        productId: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      }).strict(), req.query);
      const rows = query.productId
        ? db.prepare("SELECT * FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT ?")
            .all(query.productId, query.limit)
        : db.prepare("SELECT * FROM stock_movements ORDER BY id DESC LIMIT ?").all(query.limit);
      res.json({ data: rows });
    } catch (error) { next(error); }
  });

  // General inventory: both sellable products and raw ingredients live here.
  function inventoryItemView(id) {
    return db.prepare(
      "SELECT id, product_id AS productId, item_type AS itemType, name, category, unit, quantity, " +
      "minimum_quantity AS minimumQuantity, cost_per_unit AS costPerUnit, (SELECT price FROM products WHERE id = inventory_items.product_id) AS salePrice, active, created_at AS createdAt, updated_at AS updatedAt " +
      "FROM inventory_items WHERE id = ? AND active = 1"
    ).get(id);
  }
  app.get("/api/inventory/items", authenticate, (req, res, next) => {
    try {
      const query = parse(z.object({ itemType: z.enum(["raw_ingredient", "finished_product"]).optional() }).strict(), req.query);
      const rows = query.itemType
        ? db.prepare("SELECT id, product_id AS productId, item_type AS itemType, name, category, unit, quantity, minimum_quantity AS minimumQuantity, cost_per_unit AS costPerUnit, (SELECT price FROM products WHERE id = inventory_items.product_id) AS salePrice, active, created_at AS createdAt, updated_at AS updatedAt FROM inventory_items WHERE active = 1 AND item_type = ? ORDER BY name").all(query.itemType)
        : db.prepare("SELECT id, product_id AS productId, item_type AS itemType, name, category, unit, quantity, minimum_quantity AS minimumQuantity, cost_per_unit AS costPerUnit, (SELECT price FROM products WHERE id = inventory_items.product_id) AS salePrice, active, created_at AS createdAt, updated_at AS updatedAt FROM inventory_items WHERE active = 1 ORDER BY item_type, name").all();
      res.json({ data: rows });
    } catch (error) { next(error); }
  });
  const inventoryCreateSchema = z.object({
    itemType: z.enum(["raw_ingredient", "finished_product"]),
    name: z.string().trim().min(1).max(120), category: z.string().trim().min(1).max(80),
    unit: z.string().trim().min(1).max(24), quantity: z.number().min(0).max(MAX_QUANTITY),
    minimumQuantity: z.number().min(0).max(MAX_QUANTITY),
    costPerUnit: z.number().int().min(0).max(MAX_MONEY).nullable().optional(),
    salePrice: z.number().int().min(0).max(MAX_MONEY).optional(),
  }).strict();
  app.post("/api/inventory/items", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const input = parse(inventoryCreateSchema, req.body);
      if (input.itemType === "finished_product" && input.salePrice === undefined) {
        throw apiError(400, "VALIDATION_ERROR", "Finished products need a salePrice.");
      }
      const now = new Date().toISOString();
      const item = db.transaction(() => {
        let productId = null;
        if (input.itemType === "finished_product") {
          const p = db.prepare("INSERT INTO products (name, category, price, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
            .run(input.name, input.category, input.salePrice, now, now);
          productId = Number(p.lastInsertRowid);
          db.prepare("INSERT INTO inventory (product_id, quantity, updated_at) VALUES (?, ?, ?)").run(productId, input.quantity, now);
        }
        const inserted = db.prepare("INSERT INTO inventory_items (product_id, item_type, name, category, unit, quantity, minimum_quantity, cost_per_unit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(productId, input.itemType, input.name, input.category, input.unit, input.quantity, input.minimumQuantity, input.costPerUnit ?? null, now, now);
        const id = Number(inserted.lastInsertRowid);
        if (input.quantity > 0) db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,unit_cost,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(id, input.name, input.itemType, input.unit, "opening", input.quantity, input.quantity, "Opening stock", req.user.id, input.costPerUnit ?? null, now);
        return inventoryItemView(id);
      })();
      res.status(201).json({ data: item });
    } catch (error) { next(error); }
  });
  const inventoryPatchSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(), category: z.string().trim().min(1).max(80).optional(),
    unit: z.string().trim().min(1).max(24).optional(), minimumQuantity: z.number().min(0).max(MAX_QUANTITY).optional(),
    costPerUnit: z.number().int().min(0).max(MAX_MONEY).nullable().optional(),
    salePrice: z.number().int().min(0).max(MAX_MONEY).optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required.");
  app.patch("/api/inventory/items/:id", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const id = requireId(req.params.id, "inventory item id");
      const input = parse(inventoryPatchSchema, req.body);
      const item = inventoryItemView(id);
      if (!item) throw apiError(404, "ITEM_NOT_FOUND", "Inventory item was not found.");
      const now = new Date().toISOString();
      db.transaction(() => {
        const fields = { name: "name", category: "category", unit: "unit", minimumQuantity: "minimum_quantity", costPerUnit: "cost_per_unit" };
        for (const [key, column] of Object.entries(fields)) if (input[key] !== undefined) {
          db.prepare("UPDATE inventory_items SET " + column + " = ?, updated_at = ? WHERE id = ?").run(input[key], now, id);
          if ((key === "name" || key === "category") && item.productId) db.prepare("UPDATE products SET " + key + " = ?, updated_at = ? WHERE id = ?").run(input[key], now, item.productId);
        }
        if (input.salePrice !== undefined && item.productId) db.prepare("UPDATE products SET price = ?, updated_at = ? WHERE id = ?").run(input.salePrice, now, item.productId);
      })();
      res.json({ data: inventoryItemView(id) });
    } catch (error) { next(error); }
  });
  const itemMovementSchema = z.object({
    movementType: z.enum(["stock_in", "stock_out", "purchase", "waste", "adjustment"]),
    quantityChange: z.number().min(-MAX_QUANTITY).max(MAX_QUANTITY).refine((value) => value !== 0),
    reason: z.string().trim().min(2).max(250), unitCost: z.number().int().min(0).max(MAX_MONEY).nullable().optional(),
  }).strict();
  app.post("/api/inventory/items/:id/movements", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const id = requireId(req.params.id, "inventory item id");
      const input = parse(itemMovementSchema, req.body);
      if (["stock_in", "purchase"].includes(input.movementType) && input.quantityChange < 0) throw apiError(400, "VALIDATION_ERROR", "Stock In quantity must be positive.");
      if (["stock_out", "waste"].includes(input.movementType) && input.quantityChange > 0) throw apiError(400, "VALIDATION_ERROR", "Stock Out quantity must be negative.");
      const now = new Date().toISOString();
      const movement = db.transaction(() => {
        const item = inventoryItemView(id);
        if (!item) throw apiError(404, "ITEM_NOT_FOUND", "Inventory item was not found.");
        const resulting = item.quantity + input.quantityChange;
        if (resulting < 0) throw apiError(409, "INSUFFICIENT_STOCK", "Stock cannot be reduced below zero.", { available: item.quantity, requested: -input.quantityChange });
        db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?").run(resulting, now, id);
        if (item.productId) db.prepare("UPDATE inventory SET quantity = ?, updated_at = ? WHERE product_id = ?").run(resulting, now, item.productId);
        const result = db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,unit_cost,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(id, item.name, item.itemType, item.unit, input.movementType, input.quantityChange, resulting, input.reason, req.user.id, input.unitCost ?? item.costPerUnit, now);
        if (item.productId) db.prepare("INSERT INTO stock_movements (product_id,product_name,type,quantity_change,resulting_quantity,reason,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(item.productId, item.name, input.quantityChange > 0 ? "restock" : "manual_adjustment", input.quantityChange, resulting, input.reason, now);
        return { ...db.prepare("SELECT m.id, m.item_id AS itemId, m.item_name AS itemName, m.item_type AS itemType, m.unit, m.movement_type AS movementType, m.quantity_change AS quantityChange, m.resulting_quantity AS resultingQuantity, m.reason, m.unit_cost AS unitCost, m.created_at AS createdAt, u.id AS responsibleUserId, u.name AS responsibleUser FROM inventory_item_movements m JOIN users u ON u.id = m.responsible_user_id WHERE m.id = ?").get(Number(result.lastInsertRowid)), previousQuantity: item.quantity };
      })();
      const { previousQuantity, ...movementView } = movement;
      res.status(201).json({ data: movementView });
      runBackground(() => options.telegramReports?.inventoryChanged({ itemId: id, previousQuantity, quantity: movement.resultingQuantity }));
    } catch (error) { next(error); }
  });
  const receiptSchema = z.object({
    lines: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().positive().max(MAX_QUANTITY), unitCost: z.number().int().min(0).max(MAX_MONEY).nullable().optional() }).strict()).min(1).max(100),
    reason: z.string().trim().min(2).max(250),
  }).strict();
  app.post("/api/inventory/receipts", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const input = parse(receiptSchema, req.body);
      const now = new Date().toISOString();
      const results = db.transaction(() => input.lines.map((line) => {
        const item = inventoryItemView(line.itemId);
        if (!item) throw apiError(404, "ITEM_NOT_FOUND", "An inventory item in the receipt was not found.", { itemId: line.itemId });
        const resulting = item.quantity + line.quantity;
        db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?").run(resulting, now, item.id);
        if (item.productId) db.prepare("UPDATE inventory SET quantity = ?, updated_at = ? WHERE product_id = ?").run(resulting, now, item.productId);
        const inserted = db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,unit_cost,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(item.id, item.name, item.itemType, item.unit, "purchase", line.quantity, resulting, input.reason, req.user.id, line.unitCost ?? item.costPerUnit, now);
        return { ...db.prepare("SELECT id, item_id AS itemId, item_name AS itemName, quantity_change AS quantityChange, resulting_quantity AS resultingQuantity, movement_type AS movementType, reason, created_at AS createdAt FROM inventory_item_movements WHERE id = ?").get(Number(inserted.lastInsertRowid)), previousQuantity: item.quantity };
      }))();
      res.status(201).json({ data: results.map(({ previousQuantity, ...result }) => result) });
      for (const movement of results) runBackground(() => options.telegramReports?.inventoryChanged({
        itemId: movement.itemId, previousQuantity: movement.previousQuantity, quantity: movement.resultingQuantity,
      }));
    } catch (error) { next(error); }
  });
  app.get("/api/inventory/movements", authenticate, (req, res, next) => {
    try {
      const query = parse(z.object({ itemId: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).strict(), req.query);
      const sql = "SELECT m.id, m.item_id AS itemId, m.item_name AS itemName, m.item_type AS itemType, m.unit, m.movement_type AS movementType, m.quantity_change AS quantityChange, m.resulting_quantity AS resultingQuantity, m.reason, m.unit_cost AS unitCost, m.created_at AS createdAt, u.id AS responsibleUserId, u.name AS responsibleUser FROM inventory_item_movements m JOIN users u ON u.id = m.responsible_user_id ";
      const rows = query.itemId ? db.prepare(sql + "WHERE m.item_id = ? ORDER BY m.id DESC LIMIT ?").all(query.itemId, query.limit) : db.prepare(sql + "ORDER BY m.id DESC LIMIT ?").all(query.limit);
      res.json({ data: rows });
    } catch (error) { next(error); }
  });

  const recipeLineSchema = z.object({
    ingredientId: z.number().int().positive(),
    quantity: z.number().positive().max(MAX_QUANTITY),
  }).strict();
  app.get("/api/products/:id/recipe", authenticate, (req, res, next) => {
    try {
      const productId = requireId(req.params.id, "product id");
      if (!productView(productId)) throw apiError(404, "PRODUCT_NOT_FOUND", "Product was not found.");
      const rows = db.prepare(
        "SELECT r.inventory_item_id AS ingredientId, i.name AS ingredientName, i.unit, " +
        "r.quantity_per_product AS quantity, i.cost_per_unit AS costPerUnit " +
        "FROM product_recipes r JOIN inventory_items i ON i.id = r.inventory_item_id " +
        "WHERE r.product_id = ? AND i.active = 1 ORDER BY i.name"
      ).all(productId);
      res.json({ data: rows });
    } catch (error) { next(error); }
  });
  app.post("/api/products/:id/recipe", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const productId = requireId(req.params.id, "product id");
      const input = parse(recipeLineSchema, req.body);
      const product = productView(productId);
      if (!product) throw apiError(404, "PRODUCT_NOT_FOUND", "Product was not found.");
      const ingredient = db.prepare("SELECT id FROM inventory_items WHERE id = ? AND item_type = 'raw_ingredient' AND active = 1").get(input.ingredientId);
      if (!ingredient) throw apiError(404, "INGREDIENT_NOT_FOUND", "Active raw ingredient was not found.");
      const now = new Date().toISOString();
      db.prepare("INSERT INTO product_recipes (product_id, inventory_item_id, quantity_per_product, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(product_id, inventory_item_id) DO UPDATE SET quantity_per_product = excluded.quantity_per_product, updated_at = excluded.updated_at")
        .run(productId, input.ingredientId, input.quantity, now, now);
      res.status(200).json({ data: db.prepare("SELECT product_id AS productId, inventory_item_id AS ingredientId, quantity_per_product AS quantity FROM product_recipes WHERE product_id = ? AND inventory_item_id = ?").get(productId, input.ingredientId) });
    } catch (error) { next(error); }
  });
  app.delete("/api/products/:id/recipe/:ingredientId", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const productId = requireId(req.params.id, "product id");
      const ingredientId = requireId(req.params.ingredientId, "ingredient id");
      if (!productView(productId)) throw apiError(404, "PRODUCT_NOT_FOUND", "Product was not found.");
      db.prepare("DELETE FROM product_recipes WHERE product_id = ? AND inventory_item_id = ?").run(productId, ingredientId);
      res.json({ data: { productId, ingredientId, deleted: true } });
    } catch (error) { next(error); }
  });

  const saleSchema = z.object({
    items: z.array(z.object({
      productId: z.number().int().positive(),
      quantity: z.number().int().min(1).max(MAX_QUANTITY),
    }).strict()).min(1).max(100),
  }).strict();
  function saleView(id) {
    const sale = db.prepare(
      "SELECT id, total, status, created_at AS createdAt, refunded_at AS refundedAt, " +
      "COALESCE((SELECT SUM(cogs_total) FROM sale_items WHERE sale_id = sales.id), 0) AS cogs " +
      "FROM sales WHERE id = ?"
    ).get(id);
    if (!sale) return null;
    sale.items = db.prepare(
      "SELECT product_id AS productId, product_name AS productName, unit_price AS unitPrice, " +
      "quantity, line_total AS lineTotal, unit_cogs AS unitCogs, cogs_total AS cogsTotal, " +
      "cogs_known AS cogsKnown, recipe_snapshot AS recipeSnapshot " +
      "FROM sale_items WHERE sale_id = ? ORDER BY id"
    ).all(id);
    return sale;
  }
  app.post("/api/sales", authenticate, (req, res, next) => {
    try {
      const input = parse(saleSchema, req.body);
      const idempotencyKey = z.string().min(8).max(128).safeParse(req.get("Idempotency-Key"));
      if (!idempotencyKey.success) throw apiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key header (8 to 128 characters). ");
      const quantities = new Map();
      input.items.forEach((item) => quantities.set(
        item.productId, (quantities.get(item.productId) || 0) + item.quantity
      ));
      const canonicalRequest = JSON.stringify(Array.from(quantities.entries()).sort((a, b) => a[0] - b[0]));
      const requestHash = crypto.createHash("sha256").update(canonicalRequest).digest("hex");
      const now = new Date().toISOString();
      const saleTransaction = db.transaction(() => {
        const existing = db.prepare("SELECT id, request_hash AS requestHash FROM sales WHERE idempotency_key = ?")
          .get(idempotencyKey.data);
        if (existing) {
          if (existing.requestHash !== requestHash) throw apiError(409, "IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used for a different cart.");
          return { sale: saleView(existing.id), replayed: true, stockChanges: [] };
        }
        const lines = [];
        const stockChanges = [];
        const ingredientUsage = new Map();
        let total = 0;
        let totalCogs = 0;
        for (const [productId, quantity] of quantities.entries()) {
          const product = db.prepare(
            "SELECT p.id, p.name, p.price, p.active, i.quantity AS stock, ii.id AS inventoryItemId, " +
            "ii.cost_per_unit AS fallbackCost " +
            "FROM products p JOIN inventory i ON i.product_id = p.id " +
            "LEFT JOIN inventory_items ii ON ii.product_id = p.id WHERE p.id = ?"
          ).get(productId);
          if (!product || product.active !== 1) {
            throw apiError(404, "PRODUCT_NOT_FOUND", "A requested product is unavailable.", { productId });
          }
          if (product.stock < quantity) {
            throw apiError(409, "INSUFFICIENT_STOCK", "Not enough stock for " + product.name + ".", {
              productId, available: product.stock, requested: quantity,
            });
          }
          const lineTotal = product.price * quantity;
          if (!Number.isSafeInteger(lineTotal) || !Number.isSafeInteger(total + lineTotal)) {
            throw apiError(400, "AMOUNT_TOO_LARGE", "Sale total exceeds the supported integer amount.");
          }
          total += lineTotal;
          if (!product.inventoryItemId) throw apiError(409, "INVENTORY_ITEM_MISSING", "Inventory record is missing for " + product.name + ".");
          const recipe = db.prepare(
            "SELECT r.inventory_item_id AS ingredientId, i.name AS ingredientName, i.unit, " +
            "r.quantity_per_product AS quantityPerProduct, i.cost_per_unit AS costPerUnit " +
            "FROM product_recipes r JOIN inventory_items i ON i.id = r.inventory_item_id " +
            "WHERE r.product_id = ? AND i.active = 1 ORDER BY i.id"
          ).all(productId);
          let cogsKnown = true;
          let unitCogs = 0;
          if (recipe.length) {
            for (const ingredient of recipe) {
              const used = Number((ingredient.quantityPerProduct * quantity).toFixed(6));
              const previous = ingredientUsage.get(ingredient.ingredientId) || { ...ingredient, quantity: 0 };
              previous.quantity = Number((previous.quantity + used).toFixed(6));
              ingredientUsage.set(ingredient.ingredientId, previous);
              if (ingredient.costPerUnit === null) cogsKnown = false;
              else unitCogs += ingredient.quantityPerProduct * ingredient.costPerUnit;
            }
            unitCogs = Math.round(unitCogs);
          } else if (product.fallbackCost === null) {
            cogsKnown = false;
          } else {
            unitCogs = product.fallbackCost;
          }
          const cogsTotal = unitCogs * quantity;
          if (!Number.isSafeInteger(cogsTotal) || !Number.isSafeInteger(totalCogs + cogsTotal)) {
            throw apiError(400, "AMOUNT_TOO_LARGE", "Sale cost exceeds the supported integer amount.");
          }
          totalCogs += cogsTotal;
          lines.push({
            productId, productName: product.name, unitPrice: product.price, quantity,
            lineTotal, resultingStock: product.stock - quantity, unitCogs, cogsTotal,
            cogsKnown, recipeSnapshot: JSON.stringify(recipe), inventoryItemId: product.inventoryItemId,
          });
        }
        // Validate every ingredient before writing any sale or stock row.
        for (const usage of ingredientUsage.values()) {
          const current = db.prepare("SELECT quantity FROM inventory_items WHERE id = ? AND item_type = 'raw_ingredient' AND active = 1").get(usage.ingredientId);
          if (!current || current.quantity + 0.000001 < usage.quantity) {
            throw apiError(409, "INSUFFICIENT_INGREDIENT_STOCK", "Not enough " + usage.ingredientName + " for this checkout.", {
              ingredientId: usage.ingredientId, ingredient: usage.ingredientName,
              available: current ? current.quantity : 0, required: usage.quantity,
            });
          }
        }
        const insertedSale = db.prepare(
          "INSERT INTO sales (total, status, created_at, idempotency_key, request_hash) VALUES (?, 'completed', ?, ?, ?)"
        ).run(total, now, idempotencyKey.data, requestHash);
        const saleId = Number(insertedSale.lastInsertRowid);
        for (const line of lines) {
          stockChanges.push({ itemId: line.inventoryItemId, previousQuantity: line.resultingStock + line.quantity, quantity: line.resultingStock });
          db.prepare(
            "INSERT INTO sale_items (sale_id, product_id, product_name, unit_price, quantity, line_total, unit_cogs, cogs_total, cogs_known, recipe_snapshot) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          ).run(saleId, line.productId, line.productName, line.unitPrice, line.quantity, line.lineTotal,
            line.unitCogs, line.cogsTotal, line.cogsKnown ? 1 : 0, line.recipeSnapshot);
          const updated = db.prepare(
            "UPDATE inventory SET quantity = ?, updated_at = ? WHERE product_id = ? AND quantity >= ?"
          ).run(line.resultingStock, now, line.productId, line.quantity);
          if (updated.changes !== 1) {
            throw apiError(409, "INSUFFICIENT_STOCK", "Stock changed during checkout. Please retry.");
          }
          db.prepare(
            "INSERT INTO stock_movements " +
            "(product_id, product_name, type, quantity_change, resulting_quantity, reason, reference_type, reference_id, created_at) " +
            "VALUES (?, ?, 'sale', ?, ?, 'Checkout', 'sale', ?, ?)"
          ).run(line.productId, line.productName, -line.quantity, line.resultingStock, saleId, now);
          const inventoryItem = db.prepare("SELECT id, item_type, unit FROM inventory_items WHERE id = ?").get(line.inventoryItemId);
          db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,reference_type,reference_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(inventoryItem.id, line.productName, inventoryItem.item_type, inventoryItem.unit, "sale", -line.quantity, line.resultingStock, "Checkout sale", req.user.id, "sale", saleId, now);
          db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?").run(line.resultingStock, now, inventoryItem.id);
        }
        for (const usage of ingredientUsage.values()) {
          const current = db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(usage.ingredientId);
          const resulting = Number((current.quantity - usage.quantity).toFixed(6));
          stockChanges.push({ itemId: usage.ingredientId, previousQuantity: current.quantity, quantity: resulting });
          db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ? AND quantity >= ?")
            .run(resulting, now, usage.ingredientId, usage.quantity);
          db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,reference_type,reference_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(usage.ingredientId, usage.ingredientName, "raw_ingredient", usage.unit, "sale", -usage.quantity, resulting,
              "Recipe consumption for sale " + saleId, req.user.id, "sale", saleId, now);
        }
        return { sale: saleView(saleId), replayed: false, stockChanges };
      });
      const result = saleTransaction.immediate();
      res.status(result.replayed ? 200 : 201).json({ data: result.sale, meta: { replayed: result.replayed } });
      if (!result.replayed) {
        for (const change of result.stockChanges) runBackground(() => options.telegramReports?.inventoryChanged(change));
        runBackground(() => options.telegramReports?.paymentCompleted(result.sale.id));
      }
    } catch (error) { next(error); }
  });
  app.get("/api/sales", authenticate, (req, res, next) => {
    try {
      const query = parse(z.object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
      }).strict(), req.query);
      const ids = db.prepare("SELECT id FROM sales ORDER BY id DESC LIMIT ?").all(query.limit);
      res.json({ data: ids.map((row) => saleView(row.id)) });
    } catch (error) { next(error); }
  });
  app.get("/api/reports/financials", authenticate, (req, res, next) => {
    try {
      const dateFilter = z.object({
        start: z.string().datetime({ offset: true }).optional(),
        end: z.string().datetime({ offset: true }).optional(),
      }).strict().refine((value) => !value.start || !value.end || value.start < value.end,
        { message: "start must be earlier than end." });
      const range = parse(dateFilter, req.query);
      const row = db.prepare(
        "SELECT COALESCE(SUM(total), 0) AS totalSales, " +
        "COALESCE(SUM(CASE WHEN status = 'refunded' THEN total ELSE 0 END), 0) AS refunded, " +
        "COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS orders, " +
        "COALESCE((SELECT SUM(si.cogs_total) FROM sale_items si JOIN sales s ON s.id = si.sale_id " +
        "WHERE s.status = 'completed' AND (? IS NULL OR s.created_at >= ?) AND (? IS NULL OR s.created_at < ?)), 0) AS cogs, " +
        "COALESCE((SELECT SUM(CASE WHEN si.cogs_known = 0 THEN si.quantity ELSE 0 END) FROM sale_items si JOIN sales s ON s.id = si.sale_id " +
        "WHERE s.status = 'completed' AND (? IS NULL OR s.created_at >= ?) AND (? IS NULL OR s.created_at < ?)), 0) AS missingCostItems " +
        "FROM sales WHERE (? IS NULL OR created_at >= ?) AND (? IS NULL OR created_at < ?)"
      ).get(range.start || null, range.start || null, range.end || null, range.end || null,
        range.start || null, range.start || null, range.end || null, range.end || null,
        range.start || null, range.start || null, range.end || null, range.end || null);
      const netSales = row.totalSales - row.refunded;
      res.json({ data: { ...row, netSales, averageOrderValue: row.orders ? Math.round(netSales / row.orders) : 0, grossProfit: netSales - row.cogs } });
    } catch (error) { next(error); }
  });
  app.get("/api/sales/:id", authenticate, (req, res, next) => {
    try {
      const sale = saleView(requireId(req.params.id, "sale id"));
      if (!sale) throw apiError(404, "SALE_NOT_FOUND", "Sale was not found.");
      res.json({ data: sale });
    } catch (error) { next(error); }
  });
  app.post("/api/sales/:id/refund", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const saleId = requireId(req.params.id, "sale id");
      const now = new Date().toISOString();
      const refunded = db.transaction(() => {
        const sale = db.prepare("SELECT id, total, status FROM sales WHERE id = ?").get(saleId);
        if (!sale) throw apiError(404, "SALE_NOT_FOUND", "Sale was not found.");
        if (sale.status === "refunded") throw apiError(409, "ALREADY_REFUNDED", "This sale has already been refunded.");
        const lines = db.prepare("SELECT product_id AS productId, product_name AS productName, quantity FROM sale_items WHERE sale_id = ?").all(saleId);
        const stockChanges = [];
        for (const line of lines) {
          const current = db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(line.productId);
          const resulting = current.quantity + line.quantity;
          const item = db.prepare("SELECT id, item_type, unit FROM inventory_items WHERE product_id = ?").get(line.productId);
          if (item) stockChanges.push({ itemId: item.id, previousQuantity: current.quantity, quantity: resulting });
          db.prepare("UPDATE inventory SET quantity = ?, updated_at = ? WHERE product_id = ?").run(resulting, now, line.productId);
          if (item) {
            db.prepare("UPDATE inventory_items SET quantity = ?, updated_at = ? WHERE id = ?").run(resulting, now, item.id);
            db.prepare("INSERT INTO inventory_item_movements (item_id,item_name,item_type,unit,movement_type,quantity_change,resulting_quantity,reason,responsible_user_id,reference_type,reference_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
              .run(item.id, line.productName, item.item_type, item.unit, "refund", line.quantity, resulting, "Sale refund", req.user.id, "sale", saleId, now);
          }
          db.prepare("INSERT INTO stock_movements (product_id,product_name,type,quantity_change,resulting_quantity,reason,reference_type,reference_id,created_at) VALUES (?,?, 'restock', ?, ?, 'Sale refund', 'refund', ?, ?)")
            .run(line.productId, line.productName, line.quantity, resulting, saleId, now);
        }
        db.prepare("UPDATE sales SET status = 'refunded', refunded_at = ? WHERE id = ?").run(now, saleId);
        return { id: saleId, total: sale.total, status: "refunded", refundedAt: now, stockChanges };
      })();
      res.json({ data: { id: refunded.id, total: refunded.total, status: refunded.status, refundedAt: refunded.refundedAt } });
      for (const change of refunded.stockChanges) runBackground(() => options.telegramReports?.inventoryChanged(change));
    } catch (error) { next(error); }
  });

  const userSchema = z.object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(254),
    password: z.string().min(12).max(200),
    role: z.enum(["manager", "cashier"]),
  }).strict();
  app.post("/api/users", authenticate, allowRoles("owner"), async (req, res, next) => {
    try {
      const input = parse(userSchema, req.body);
      const hash = await bcrypt.hash(input.password, 12);
      const inserted = db.prepare(
        "INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(input.name, input.email.toLowerCase(), hash, input.role, new Date().toISOString());
      const user = db.prepare("SELECT id, name, email, role FROM users WHERE id = ?")
        .get(Number(inserted.lastInsertRowid));
      res.status(201).json({ data: publicUser(user) });
    } catch (error) { next(error); }
  });

  // Never expose backend configuration, the SQLite file, or installed modules.
  app.use("/backend", (req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Resource was not found." } }));
  // Serve the existing static POS from the same origin as this API.
  app.use(express.static(path.resolve(__dirname, "..")));
  app.use((req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "API route was not found." } });
  });
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } });
    }
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/i.test(error.message || "")) {
      return res.status(409).json({ error: { code: "CONFLICT", message: "A record with that unique value already exists." } });
    }
    const status = Number.isInteger(error.status) ? error.status : 500;
    const code = error.code || (status === 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR");
    const message = status === 500 ? "An unexpected server error occurred." : error.message;
    if (status === 500) console.error(error);
    const body = { error: { code, message } };
    if (error.details !== undefined) body.error.details = error.details;
    res.status(status).json(body);
  });
  return app;
}
module.exports = { createApp };
