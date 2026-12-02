const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDatabase, runMigrations } = require("../db");
const { createApp } = require("../app");
const { createTelegramService, splitTelegramText, localDayRange } = require("../telegram/service");
const { createReportService, weekBounds } = require("../telegram/reports");

const config = {
  jwtSecret: "test-jwt-secret-that-is-long-enough-for-tests",
  adminBootstrapToken: "test-bootstrap-token-123456",
};
function setup(extra = {}) {
  const db = openDatabase(":memory:");
  return { db, app: createApp({ db, config, ...extra }) };
}
async function createOwnerToken(app) {
  const response = await request(app).post("/api/auth/bootstrap").send({
    bootstrapToken: config.adminBootstrapToken,
    name: "Test Owner",
    email: "owner@example.test",
    password: "correct-horse-battery",
  });
  assert.equal(response.status, 201);
  return response.body.data.token;
}

test("database health and repeatable migrations", async () => {
  const { db, app } = setup();
  try {
    const health = await request(app).get("/api/health").expect(200);
    assert.deepEqual(health.body.data, { status: "ok", database: "connected" });
    runMigrations(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get().count, 7);
  } finally { db.close(); }
});

test("bootstrap, login, and protected routes", async () => {
  const { db, app } = setup();
  try {
    const unauthenticated = await request(app).get("/api/products").expect(401);
    assert.equal(unauthenticated.body.error.code, "AUTHENTICATION_REQUIRED");
    const token = await createOwnerToken(app);
    await request(app).post("/api/auth/bootstrap").send({
      bootstrapToken: config.adminBootstrapToken,
      name: "Second", email: "second@example.test", password: "another-long-password",
    }).expect(409);
    const login = await request(app).post("/api/auth/login").send({
      email: "owner@example.test", password: "correct-horse-battery",
    }).expect(200);
    assert.equal(login.body.data.user.role, "owner");
    assert.ok(token);
  } finally { db.close(); }
});

test("checkout is atomic, server-priced, and writes stock movements", async () => {
  const { db, app } = setup();
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const invalid = await request(app).post("/api/products").set(auth).send({
      name: "Bad", category: "Drinks", price: -1,
    }).expect(400);
    assert.equal(invalid.body.error.code, "VALIDATION_ERROR");

    const created = await request(app).post("/api/products").set(auth).send({
      name: "Kopi", category: "Drinks", price: 25000,
    }).expect(201);
    const productId = created.body.data.id;
    await request(app).post("/api/inventory/" + productId + "/movements").set(auth).send({
      type: "restock", quantityChange: 5, reason: "Opening stock",
    }).expect(201);
    const sale = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "kopi-sale-test-0001").send({
      items: [{ productId, quantity: 2 }],
    }).expect(201);
    assert.equal(sale.body.data.total, 50000);
    assert.equal(sale.body.data.items[0].unitPrice, 25000);

    const inventory = await request(app).get("/api/inventory").set(auth).expect(200);
    assert.equal(inventory.body.data[0].quantity, 3);
    const movements = await request(app).get("/api/stock-movements?productId=" + productId)
      .set(auth).expect(200);
    assert.equal(movements.body.data.length, 2);
    assert.equal(movements.body.data[0].type, "sale");
    assert.equal(movements.body.data[0].quantity_change, -2);
    assert.equal(movements.body.data[0].resulting_quantity, 3);

    const insufficient = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "kopi-insufficient-01").send({
      items: [{ productId, quantity: 4 }],
    }).expect(409);
    assert.equal(insufficient.body.error.code, "INSUFFICIENT_STOCK");
    const sales = await request(app).get("/api/sales").set(auth).expect(200);
    assert.equal(sales.body.data.length, 1);
    assert.equal(db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(productId).quantity, 3);
    const refund = await request(app).post("/api/sales/1/refund").set(auth).send({}).expect(200);
    assert.equal(refund.body.data.status, "refunded");
    assert.equal(db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(productId).quantity, 5);
    const genericHistory = await request(app).get("/api/inventory/movements").set(auth).expect(200);
    assert.ok(genericHistory.body.data.some((entry) => entry.movementType === "refund" && entry.responsibleUser === "Test Owner"));
    await request(app).post("/api/sales/1/refund").set(auth).send({}).expect(409);
  } finally { db.close(); }
});

test("recipe checkout deducts finished and raw stock, snapshots integer COGS, and is idempotent", async () => {
  const { db, app } = setup();
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const cappuccino = await request(app).post("/api/products").set(auth).send({ name: "Cappuccino", category: "Drinks", price: 25000 }).expect(201);
    const productId = cappuccino.body.data.id;
    await request(app).post("/api/inventory/" + productId + "/movements").set(auth).send({ type: "restock", quantityChange: 5, reason: "Finished drinks prep" }).expect(201);
    const beans = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Coffee beans", category: "Coffee beans", unit: "g", quantity: 100, minimumQuantity: 10, costPerUnit: 2 }).expect(201);
    const milk = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Milk", category: "Milk", unit: "ml", quantity: 1000, minimumQuantity: 100, costPerUnit: 1 }).expect(201);
    const sugar = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Sugar", category: "Sugar", unit: "g", quantity: 100, minimumQuantity: 10, costPerUnit: 1 }).expect(201);
    for (const [ingredient, quantity] of [[beans, 18], [milk, 150], [sugar, 10]]) {
      await request(app).post("/api/products/" + productId + "/recipe").set(auth).send({ ingredientId: ingredient.body.data.id, quantity }).expect(200);
    }
    const recipe = await request(app).get("/api/products/" + productId + "/recipe").set(auth).expect(200);
    assert.equal(recipe.body.data.length, 3);
    const saleRequest = { items: [{ productId, quantity: 2 }] };
    const first = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "cappuccino-checkout-0001").send(saleRequest).expect(201);
    assert.equal(first.body.data.total, 50000);
    assert.equal(first.body.data.cogs, 392);
    assert.equal(first.body.data.items[0].unitCogs, 196);
    assert.equal(first.body.data.items[0].cogsTotal, 392);
    assert.equal(first.body.data.items[0].cogsKnown, 1);

    const replay = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "cappuccino-checkout-0001").send(saleRequest).expect(200);
    assert.equal(replay.body.meta.replayed, true);
    const changedCart = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "cappuccino-checkout-0001").send({ items: [{ productId, quantity: 1 }] }).expect(409);
    assert.equal(changedCart.body.error.code, "IDEMPOTENCY_KEY_REUSED");

    const stock = db.prepare("SELECT p.id, i.quantity AS productQuantity FROM products p JOIN inventory i ON i.product_id = p.id WHERE p.id = ?").get(productId);
    assert.equal(stock.productQuantity, 3);
    for (const [ingredient, expected] of [[beans, 64], [milk, 700], [sugar, 80]]) {
      const row = db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(ingredient.body.data.id);
      assert.equal(row.quantity, expected);
      const history = await request(app).get("/api/inventory/movements?itemId=" + ingredient.body.data.id).set(auth).expect(200);
      assert.equal(history.body.data[0].movementType, "sale");
      assert.equal(history.body.data[0].quantityChange, expected - ingredient.body.data.quantity);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sales").get().count, 1);
    const report = await request(app).get("/api/reports/financials").set(auth).expect(200);
    assert.equal(report.body.data.netSales, 50000);
    assert.equal(report.body.data.cogs, 392);
    assert.equal(report.body.data.grossProfit, 49608);
    assert.equal(report.body.data.orders, 1);
    const boundedReport = await request(app).get("/api/reports/financials")
      .query({ start: "2000-01-01T00:00:00.000Z", end: "2100-01-01T00:00:00.000Z" })
      .set(auth).expect(200);
    assert.equal(boundedReport.body.data.grossProfit, 49608);
  } finally { db.close(); }
});

test("ingredient shortage and a mid-transaction failure roll back every checkout write", async () => {
  const { db, app } = setup();
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const product = await request(app).post("/api/products").set(auth).send({ name: "Tea Latte", category: "Drinks", price: 18000 }).expect(201);
    const productId = product.body.data.id;
    await request(app).post("/api/inventory/" + productId + "/movements").set(auth).send({ type: "restock", quantityChange: 5, reason: "Prepared" }).expect(201);
    const milk = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Rollback milk", category: "Milk", unit: "ml", quantity: 5, minimumQuantity: 0, costPerUnit: 1 }).expect(201);
    await request(app).post("/api/products/" + productId + "/recipe").set(auth).send({ ingredientId: milk.body.data.id, quantity: 3 }).expect(200);
    const shortage = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "tea-shortage-checkout").send({ items: [{ productId, quantity: 2 }] }).expect(409);
    assert.equal(shortage.body.error.code, "INSUFFICIENT_INGREDIENT_STOCK");
    assert.equal(db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(productId).quantity, 5);
    assert.equal(db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(milk.body.data.id).quantity, 5);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sales").get().count, 0);

    await request(app).post("/api/inventory/items/" + milk.body.data.id + "/movements").set(auth).send({ movementType: "stock_in", quantityChange: 10, reason: "Rollback test stock" }).expect(201);
    db.exec("CREATE TRIGGER force_recipe_ledger_failure BEFORE INSERT ON inventory_item_movements WHEN NEW.movement_type = 'sale' AND NEW.item_type = 'raw_ingredient' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "tea-rollback-checkout").send({ items: [{ productId, quantity: 2 }] }).expect(500);
    } finally { console.error = originalConsoleError; }
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sales").get().count, 0);
    assert.equal(db.prepare("SELECT quantity FROM inventory WHERE product_id = ?").get(productId).quantity, 5);
    assert.equal(db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(milk.body.data.id).quantity, 15);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_movements WHERE type = 'sale'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_item_movements WHERE movement_type = 'sale'").get().count, 0);
  } finally { db.close(); }
});

test("cashier can read and sell but cannot manage products or stock", async () => {
  const { db, app } = setup();
  try {
    const ownerToken = await createOwnerToken(app);
    const ownerAuth = { Authorization: "Bearer " + ownerToken };
    const product = await request(app).post("/api/products").set(ownerAuth).send({
      name: "Tea", category: "Drinks", price: 8000,
    }).expect(201);
    const productId = product.body.data.id;
    await request(app).post("/api/inventory/" + productId + "/movements").set(ownerAuth).send({
      type: "restock", quantityChange: 1, reason: "Test stock",
    }).expect(201);
    const user = await request(app).post("/api/users").set(ownerAuth).send({
      name: "Cashier",
      email: "cashier@example.test",
      password: "cashier-password-123",
      role: "cashier",
    }).expect(201);
    assert.equal(user.body.data.role, "cashier");

    const login = await request(app).post("/api/auth/login").send({
      email: "cashier@example.test", password: "cashier-password-123",
    }).expect(200);
    const auth = { Authorization: "Bearer " + login.body.data.token };
    await request(app).get("/api/ai/agents").set(auth).expect(403);
    const cashierSale = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "cashier-sale-test-0001").send({
      items: [{ productId, quantity: 1 }],
    }).expect(201);
    assert.equal(cashierSale.body.data.total, 8000);
    const deniedProduct = await request(app).post("/api/products").set(auth).send({
      name: "Tea", category: "Drinks", price: 8000,
    }).expect(403);
    assert.equal(deniedProduct.body.error.code, "FORBIDDEN");
    const deniedMovement = await request(app).post("/api/inventory/" + productId + "/movements").set(auth).send({
      type: "restock", quantityChange: 5, reason: "denied",
    }).expect(403);
    assert.equal(deniedMovement.body.error.code, "FORBIDDEN");
  } finally { db.close(); }
});

test("ingredient stock movements are authorized, non-negative, audited, and persistent", async () => {
  const { db, app } = setup();
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const created = await request(app).post("/api/inventory/items").set(auth).send({
      itemType: "raw_ingredient", name: "Coffee beans", category: "Coffee beans",
      unit: "g", quantity: 500, minimumQuantity: 100, costPerUnit: 2,
    }).expect(201);
    const id = created.body.data.id;
    assert.equal(created.body.data.quantity, 500);
    const received = await request(app).post("/api/inventory/items/" + id + "/movements").set(auth).send({
      movementType: "stock_in", quantityChange: 250, reason: "Supplier delivery", unitCost: 3,
    }).expect(201);
    assert.equal(received.body.data.resultingQuantity, 750);
    assert.equal(received.body.data.responsibleUser, "Test Owner");
    await request(app).post("/api/inventory/items/" + id + "/movements").set(auth).send({
      movementType: "stock_out", quantityChange: -200, reason: "Production use",
    }).expect(201);
    const denied = await request(app).post("/api/inventory/items/" + id + "/movements").set(auth).send({
      movementType: "stock_out", quantityChange: -1000, reason: "Too much",
    }).expect(409);
    assert.equal(denied.body.error.code, "INSUFFICIENT_STOCK");
    const history = await request(app).get("/api/inventory/movements?itemId=" + id).set(auth).expect(200);
    assert.equal(history.body.data.length, 3);
    assert.equal(history.body.data[0].quantityChange, -200);
    const itemAfter = await request(app).get("/api/inventory/items").set(auth).expect(200);
    assert.equal(itemAfter.body.data[0].quantity, 550);
    assert.equal(db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(id).quantity, 550);
  } finally { db.close(); }
});

test("inventory item and movement survive closing and reopening the SQLite file", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pos-inventory-"));
  const file = path.join(directory, "inventory.sqlite");
  let db = openDatabase(file);
  try {
    const app = createApp({ db, config });
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const item = await request(app).post("/api/inventory/items").set(auth).send({
      itemType: "raw_ingredient", name: "Milk", category: "Milk", unit: "ml",
      quantity: 1000, minimumQuantity: 200, costPerUnit: 1,
    }).expect(201);
    await request(app).post("/api/inventory/items/" + item.body.data.id + "/movements").set(auth).send({
      movementType: "stock_out", quantityChange: -125, reason: "Drink preparation",
    }).expect(201);
    db.close();
    db = openDatabase(file);
    const persistedItem = db.prepare("SELECT quantity FROM inventory_items WHERE id = ?").get(item.body.data.id);
    const persistedMovement = db.prepare("SELECT COUNT(*) AS count FROM inventory_item_movements WHERE item_id = ?").get(item.body.data.id);
    assert.equal(persistedItem.quantity, 875);
    assert.equal(persistedMovement.count, 2);
  } finally {
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("inventory, finance, and sales agents run independently on verified SQLite facts", async () => {
  const providerCalls = [];
  const aiProvider = {
    name: "mock-provider", model: "mock-model",
    async summarize(input) {
      providerCalls.push(input.agentName);
      return { commentary: { summary: "Review the verified records and follow the documented operating process.", observations: ["The database snapshot is the source for every reported fact."] }, usage: { inputTokens: 25, outputTokens: 18 } };
    },
  };
  const { db, app } = setup({ aiProvider });
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const product = await request(app).post("/api/products").set(auth).send({ name: "Mocha", category: "Drinks", price: 28000 }).expect(201);
    await request(app).post("/api/inventory/" + product.body.data.id + "/movements").set(auth).send({ type: "restock", quantityChange: 4, reason: "AI test opening stock" }).expect(201);
    const bean = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "AI test beans", category: "Coffee beans", unit: "g", quantity: 20, minimumQuantity: 50, costPerUnit: 2 }).expect(201);
    const sale = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "ai-agents-sale-0001").send({ items: [{ productId: product.body.data.id, quantity: 1 }] }).expect(201);
    assert.equal(sale.body.data.total, 28000);

    const inventory = await request(app).post("/api/ai/agents/inventory_manager/run").set(auth).send({}).expect(201);
    const beanRecommendation = inventory.body.data.report.summary.restockRecommendations.find((item) => item.itemId === bean.body.data.id);
    assert.equal(beanRecommendation.recommendedQuantity, 30);
    assert.equal(inventory.body.data.report.permissions.mode, "read_only");
    const finance = await request(app).post("/api/ai/agents/finance_analyst/run").set(auth).send({ period: "today" }).expect(201);
    assert.equal(finance.body.data.report.summary.totalSales, 28000);
    assert.equal(finance.body.data.report.summary.cogs, 0);
    assert.equal(finance.body.data.report.summary.netProfit, null);
    assert.equal(finance.body.data.report.summary.expenseDataAvailable, false);
    const sales = await request(app).post("/api/ai/agents/sales_analyst/run").set(auth).send({ period: "7d" }).expect(201);
    assert.equal(sales.body.data.report.summary.bestsellers[0].productName, "Mocha");
    assert.deepEqual(providerCalls.sort(), ["finance_analyst", "inventory_manager", "sales_analyst"]);

    const task = await request(app).get("/api/ai/tasks/" + inventory.body.data.taskId).set(auth).expect(200);
    assert.equal(task.body.data.task.status, "succeeded");
    assert.equal(task.body.data.report.approvalStatus, "read_only");
    assert.ok(task.body.data.logs.some((entry) => entry.event === "database.snapshot_loaded"));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM ai_agent_reports").get().count, 3);
    assert.equal(db.prepare("SELECT quantity FROM inventory_items WHERE id=?").get(bean.body.data.id).quantity, 20);
  } finally { db.close(); }
});

test("Operations Manager combines completed specialist reports without enabling writes", async () => {
  const providerCalls = [];
  const aiProvider = {
    name: "mock-provider", model: "mock-model",
    async summarize({ agentName }) {
      providerCalls.push(agentName);
      return { commentary: { summary: "Coordinate the verified findings and review operational priorities.", observations: ["Any proposed change remains subject to a manager review."] }, usage: { inputTokens: 30, outputTokens: 20 } };
    },
  };
  const { db, app } = setup({ aiProvider });
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Ops low milk", category: "Milk", unit: "ml", quantity: 0, minimumQuantity: 200, costPerUnit: 1 }).expect(201);
    const response = await request(app).post("/api/ai/agents/operations_manager/run").set(auth).send({ financePeriod: "week", salesPeriod: "7d" }).expect(201);
    assert.equal(response.body.data.status, "succeeded");
    assert.equal(providerCalls.length, 4);
    assert.ok(providerCalls.includes("operations_manager"));
    const report = response.body.data.report;
    assert.equal(report.specialists.inventory_manager.status, "succeeded");
    assert.equal(report.specialists.finance_analyst.report.summary.netProfit, null);
    assert.ok(report.riskHighlights.some((risk) => risk.category === "out_of_stock" && risk.itemName === "Ops low milk"));
    assert.equal(report.permissions.actionsExecuted, false);
    const taskTree = db.prepare("SELECT COUNT(*) AS count FROM ai_agent_tasks WHERE parent_task_id = ?").get(response.body.data.taskId);
    assert.equal(taskTree.count, 3);
  } finally { db.close(); }
});

test("AI provider failure is isolated from POS checkout", async () => {
  const { db, app } = setup();
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const unavailable = await request(app).post("/api/ai/agents/sales_analyst/run").set(auth).send({}).expect(503);
    assert.equal(unavailable.body.error.code, "AI_PROVIDER_DISABLED");
    const task = db.prepare("SELECT status FROM ai_agent_tasks WHERE agent_name='sales_analyst'").get();
    assert.equal(task.status, "failed");
    const product = await request(app).post("/api/products").set(auth).send({ name: "AI offline tea", category: "Tea", price: 5000 }).expect(201);
    await request(app).post("/api/inventory/" + product.body.data.id + "/movements").set(auth).send({ type: "restock", quantityChange: 1, reason: "Test" }).expect(201);
    const checkout = await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "ai-offline-checkout-01").send({ items: [{ productId: product.body.data.id, quantity: 1 }] }).expect(201);
    assert.equal(checkout.body.data.total, 5000);
  } finally { db.close(); }
});

test("AI task timeout is recorded and returned without affecting checkout routes", async () => {
  const configWithShortTimeout = { ...config, AI_TIMEOUT_MS: 5, AI_MAX_INPUT_TOKENS: 6000, AI_MAX_OUTPUT_TOKENS: 64, AI_MAX_INPUT_CHARS: 20000 };
  const { db, app } = setup({ config: configWithShortTimeout, aiProvider: {
    name: "slow-test-provider", model: "mock",
    summarize: () => new Promise((resolve) => setTimeout(() => resolve({ commentary: { summary: "Late result ignored.", observations: [] } }), 30)),
  } });
  try {
    const token = await createOwnerToken(app);
    const response = await request(app).post("/api/ai/agents/inventory_manager/run").set({ Authorization: "Bearer " + token }).send({}).expect(504);
    assert.equal(response.body.error.code, "AI_TIMEOUT");
    assert.equal(db.prepare("SELECT status FROM ai_agent_tasks WHERE agent_name='inventory_manager'").get().status, "failed");
    assert.ok(db.prepare("SELECT COUNT(*) AS count FROM ai_agent_logs WHERE event='task.failed'").get().count > 0);
  } finally { db.close(); }
});

// The Telegram chat commands (/stock, /sales, /report, ...) now report the POS
// page's synced data; their tests are in tests/pos-sync.test.js.

test("Telegram rejects unauthorized chats, deduplicates updates, and splits long messages", async () => {
  const { db } = setup();
  const sent = [];
  try {
    const service = createTelegramService({
      db,
      config: { TELEGRAM_BOT_TOKEN: "unit-test-token", telegramAllowedChatIds: ["123"], REPORT_TIMEZONE: "Asia/Jakarta" },
      fetchImpl: async (_url, options) => {
        sent.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ ok: true, result: {} }) };
      },
    });
    const unauthorized = { update_id: 200, message: { text: "/income", chat: { id: 456 } } };
    await service.handleUpdate(unauthorized);
    await service.handleUpdate(unauthorized);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /not authorized/i);
    const row = db.prepare("SELECT authorized, status FROM telegram_report_requests WHERE update_id=200").get();
    assert.deepEqual(row, { authorized: 0, status: "unauthorized" });
    const chunks = splitTelegramText("a".repeat(9000));
    assert.ok(chunks.length > 1);
    const unicodeChunks = splitTelegramText("☕".repeat(5000));
    assert.ok(chunks.every((chunk) => Array.from(chunk).length <= 4096));
    assert.ok(unicodeChunks.every((chunk) => Array.from(chunk).length <= 4096));
    assert.equal(Array.from(unicodeChunks.join("")).length, 5000);
  } finally { db.close(); }
});

test("Telegram delivery errors are logged without leaking the bot token", async () => {
  const { db } = setup();
  try {
    const service = createTelegramService({
      db,
      config: { TELEGRAM_BOT_TOKEN: "secret-token-for-test", telegramAllowedChatIds: ["123"], REPORT_TIMEZONE: "Asia/Jakarta" },
      fetchImpl: async () => { throw new Error("request failed for secret-token-for-test"); },
    });
    await service.handleUpdate({ update_id: 300, message: { text: "/start", chat: { id: 123 } } });
    const result = db.prepare("SELECT status, error_code FROM telegram_report_requests WHERE update_id=300").get();
    assert.equal(result.status, "failed");
    assert.equal(result.error_code, "DELIVERY_FAILED");
    assert.equal(JSON.stringify(result).includes("secret-token-for-test"), false);
  } finally { db.close(); }
});

test("Telegram reporting uses configured local calendar-day boundaries", () => {
  const range = localDayRange("Asia/Jakarta", new Date("2026-10-27T05:00:00.000Z"));
  assert.deepEqual(range, {
    date: "2026-10-27",
    start: "2026-10-26T17:00:00.000Z",
    end: "2026-10-27T17:00:00.000Z",
  });
});

test("manual daily, weekly, and low-stock report delivery works with scheduler disabled", async () => {
  const db = openDatabase(":memory:");
  const sent = [];
  const testConfig = { ...config, REPORT_TIMEZONE: "Asia/Jakarta", REPORT_SCHEDULER_ENABLED: false, telegramAllowedChatIds: ["123"] };
  const telegram = { enabled: true, sendChunk: async (chat, text) => { sent.push({ chat, text }); } };
  const reports = createReportService({ db, config: testConfig, telegram, clock: () => new Date("2026-10-28T03:00:00.000Z") });
  const app = createApp({ db, config, telegramReports: reports });
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Scheduled test milk", category: "Milk", unit: "ml", quantity: 2, minimumQuantity: 8, costPerUnit: 50 }).expect(201);
    assert.equal(reports.start(), false);
    for (const reportType of ["daily", "weekly", "low_stock"]) {
      const response = await request(app).post("/api/telegram/reports/manual").set(auth).send({ reportType }).expect(200);
      assert.equal(response.body.data.status, "delivered");
    }
    assert.ok(sent.some((item) => item.text.includes("DAILY PAYMENT REPORT")));
    assert.ok(sent.some((item) => item.text.includes("WEEKLY OPERATIONS · 2026-10-19 to 2026-10-25")));
    assert.ok(sent.some((item) => item.text.includes("Scheduled test milk: 2 ml (minimum 8 ml)")));
    assert.equal(reports.listRuns(10).length, 3);
  } finally { db.close(); }
});

test("low-stock alerts deduplicate an incident and reset after replenishment", async () => {
  const db = openDatabase(":memory:");
  const sent = [];
  const reports = createReportService({
    db,
    config: { ...config, REPORT_TIMEZONE: "Asia/Jakarta", REPORT_SCHEDULER_ENABLED: true, telegramAllowedChatIds: ["123"] },
    telegram: { enabled: true, sendChunk: async (_chat, text) => { sent.push(text); } },
  });
  const app = createApp({ db, config, telegramReports: reports });
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const item = await request(app).post("/api/inventory/items").set(auth).send({ itemType: "raw_ingredient", name: "Incident oat milk", category: "Milk", unit: "ml", quantity: 10, minimumQuantity: 8 }).expect(201);
    const id = item.body.data.id;
    await request(app).post(`/api/inventory/items/${id}/movements`).set(auth).send({ movementType: "stock_out", quantityChange: -3, reason: "Cross low-stock threshold" }).expect(201);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await request(app).post(`/api/inventory/items/${id}/movements`).set(auth).send({ movementType: "stock_out", quantityChange: -1, reason: "Continue stock use" }).expect(201);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM telegram_low_stock_incidents").get().count, 1);
    assert.match(sent[0], /Incident oat milk: 7 ml remaining \(minimum 8 ml\)/);
    await request(app).post(`/api/inventory/items/${id}/movements`).set(auth).send({ movementType: "stock_in", quantityChange: 3, reason: "Replenish above minimum" }).expect(201);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(db.prepare("SELECT status FROM telegram_low_stock_incidents WHERE item_id=?").get(id).status, "resolved");
    await request(app).post(`/api/inventory/items/${id}/movements`).set(auth).send({ movementType: "stock_out", quantityChange: -2, reason: "Second threshold crossing" }).expect(201);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM telegram_low_stock_incidents").get().count, 2);
    assert.equal(sent.length, 2);
  } finally { db.close(); }
});

test("weekly scheduler uses Jakarta Monday 09:00 and persists one run per week", async () => {
  const db = openDatabase(":memory:");
  const sent = [];
  const now = new Date("2026-10-27T03:00:00.000Z");
  const reports = createReportService({
    db,
    config: { ...config, REPORT_TIMEZONE: "Asia/Jakarta", REPORT_SCHEDULER_ENABLED: true, REPORT_SCHEDULER_INTERVAL_MS: 1000, telegramAllowedChatIds: ["123"] },
    telegram: { enabled: true, sendChunk: async (_chat, text) => { sent.push(text); } },
    clock: () => now,
  });
  try {
    assert.deepEqual(weekBounds("Asia/Jakarta", now), {
      startDate: "2026-10-19", endDate: "2026-10-26",
      start: "2026-10-18T17:00:00.000Z", end: "2026-10-25T17:00:00.000Z",
    });
    await reports.checkSchedules();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await reports.checkSchedules();
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM telegram_report_runs WHERE run_key='weekly-2026-10-19'").get().count, 1);
    assert.equal(db.prepare("SELECT status FROM telegram_report_runs WHERE run_key='weekly-2026-10-19'").get().status, "delivered");
    assert.equal(sent.length, 1);
    const restarted = createReportService({
      db,
      config: { ...config, REPORT_TIMEZONE: "Asia/Jakarta", REPORT_SCHEDULER_ENABLED: true, REPORT_SCHEDULER_INTERVAL_MS: 1000, telegramAllowedChatIds: ["123"] },
      telegram: { enabled: true, sendChunk: async (_chat, text) => { sent.push(text); } },
      clock: () => now,
    });
    await restarted.checkSchedules();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, 1);
    await restarted.stop();
  } finally { await reports.stop(); db.close(); }
});

test("temporary Telegram rejections retry from persisted delivery state", async () => {
  const db = openDatabase(":memory:");
  let now = new Date("2026-10-26T00:30:00.000Z"); // Monday 07:30 in Jakarta.
  let calls = 0;
  const reports = createReportService({
    db,
    config: { ...config, REPORT_TIMEZONE: "Asia/Jakarta", REPORT_SCHEDULER_ENABLED: true, REPORT_RETRY_LIMIT: 4, telegramAllowedChatIds: ["123"] },
    telegram: { enabled: true, sendChunk: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("busy"), { code: 503, retryable: true });
    } },
    clock: () => now,
  });
  try {
    const first = await reports.manual("daily");
    assert.equal(first.status, "retry_wait");
    now = new Date(now.getTime() + 5000);
    await reports.checkSchedules();
    assert.equal(reports.listRuns(1)[0].status, "delivered");
    assert.equal(reports.listRuns(1)[0].attempts, 2);
  } finally { await reports.stop(); db.close(); }
});

test("checkout reporting callback fires only for a newly completed sale", async () => {
  const calls = [];
  const telegramReports = {
    async paymentCompleted(saleId) { calls.push(saleId); },
    async inventoryChanged() {},
  };
  const { db, app } = setup({ telegramReports });
  try {
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const product = await request(app).post("/api/products").set(auth).send({ name: "Report callback tea", category: "Tea", price: 4000 }).expect(201);
    await request(app).post("/api/inventory/" + product.body.data.id + "/movements").set(auth).send({ type: "restock", quantityChange: 3, reason: "Test" }).expect(201);
    const data = { items: [{ productId: product.body.data.id, quantity: 1 }] };
    await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "daily-report-pay-0001").send(data).expect(201);
    await request(app).post("/api/sales").set(auth).set("Idempotency-Key", "daily-report-pay-0001").send(data).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1);
  } finally { db.close(); }
});

test("AI Team Dashboard aggregates authorized agent, recommendation, approval, log, and Telegram history", async () => {
  const provider = {
    name: "dashboard-test-provider", model: "mock-v1",
    async summarize() {
      return { commentary: { summary: "Stock and finance data were reviewed.", observations: ["Review the saved stock threshold before placing an order."] } };
    },
  };
  const { db, app } = setup({ aiProvider: provider });
  try {
    await request(app).get("/api/ai/dashboard").expect(401);
    const token = await createOwnerToken(app);
    const auth = { Authorization: "Bearer " + token };
    const low = await request(app).post("/api/inventory/items").set(auth).send({
      itemType: "raw_ingredient", name: "Dashboard milk", category: "Milk", unit: "ml",
      quantity: 3, minimumQuantity: 10, costPerUnit: 25,
    }).expect(201);
    const agentRun = await request(app).post("/api/ai/agents/inventory_manager/run").set(auth).send({}).expect(201);
    db.prepare("UPDATE ai_agent_reports SET approval_status='pending' WHERE task_id=?").run(agentRun.body.data.taskId);
    const reportText = JSON.stringify({
      run_key: "dashboard-telegram-history", report_type: "daily", status: "delivered",
      report_text: "verified report", recipients_json: '["123"]', delivered_parts: 1, total_parts: 1,
      due_at: new Date().toISOString(), created_at: new Date().toISOString(), completed_at: new Date().toISOString(),
    });
    const savedRun = JSON.parse(reportText);
    db.prepare(`INSERT INTO telegram_report_runs
      (run_key,report_type,status,report_text,recipients_json,delivered_parts,total_parts,due_at,created_at,completed_at)
      VALUES (@run_key,@report_type,@status,@report_text,@recipients_json,@delivered_parts,@total_parts,@due_at,@created_at,@completed_at)`)
      .run(savedRun);
    db.prepare(`INSERT INTO telegram_report_requests
      (update_id,chat_id,command,authorized,status,created_at,completed_at)
      VALUES (7001,'123','stock',1,'delivered',?,?)`).run(new Date().toISOString(), new Date().toISOString());

    const dashboard = await request(app).get("/api/ai/dashboard").set(auth).expect(200);
    assert.equal(dashboard.body.data.agents.length, 4);
    assert.equal(dashboard.body.data.agents.find((agent) => agent.name === "inventory_manager").status, "succeeded");
    assert.equal(dashboard.body.data.pendingRecommendations[0].itemName, "Dashboard milk");
    assert.equal(dashboard.body.data.pendingRecommendations[0].recommendedQuantity, 7);
    assert.equal(dashboard.body.data.pendingApprovals.length, 1);
    assert.ok(dashboard.body.data.reports.some((report) => report.taskId === agentRun.body.data.taskId));
    assert.ok(dashboard.body.data.telegramNotifications.some((item) => item.kind === "report" && item.status === "delivered"));
    assert.ok(dashboard.body.data.telegramNotifications.some((item) => item.kind === "command" && item.command === "stock"));
    assert.ok(dashboard.body.data.logs.some((entry) => entry.event === "database.snapshot_loaded"));
    assert.equal(JSON.stringify(dashboard.body.data).includes("verified report"), false);
    assert.equal(JSON.stringify(dashboard.body.data).includes('"123"'), false);
  } finally { db.close(); }
});
