const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { openDatabase } = require("../db");
const { createApp } = require("../app");
const { createTelegramService } = require("../telegram/service");
const { calculateDashboard, periodFor, periodLabel, formatRupiah, parsePeriodArgs } = require("../pos-sync/dashboard");

const config = {
  jwtSecret: "test-jwt-secret-that-is-long-enough-for-tests",
  adminBootstrapToken: "test-bootstrap-token-123456",
  PORT: 3001,
};
const TZ = "Asia/Jakarta";
// Saturday 7 Nov 2026, 13:00 in Jakarta
const NOW = new Date("2026-11-07T06:00:00.000Z");

// POS data in exactly the shape app.js keeps in localStorage
function fixture() {
  return {
    products: [
      { id: 1, name: "Kopi Hitam", price: 15000, category: "Drinks", recipe: [{ ingredientId: 1, qty: 15 }] },
      { id: 2, name: "Es Teh Manis", price: 8000, category: "Drinks" },
      { id: 3, name: "Cappuccino", price: 25000, category: "Drinks", cost: 7000, recipe: [] },
      { id: 4, name: "Roti Bakar", price: 18000, category: "Food", cost: 5000 },
    ],
    stock: { 1: { qty: 18, threshold: 5 }, 2: { qty: 5, threshold: 5 }, 3: { qty: 20, threshold: 5 } },
    sales: [
      // 00:30 on 7 Nov in Jakarta (still 6 Nov in UTC): today
      { id: 1, date: "2026-11-06T17:30:00.000Z", items: [{ productId: 1, name: "Kopi Hitam", price: 15000, qty: 2 }], total: 30000, refunded: false },
      // 23:59 on 6 Nov in Jakarta: this week, not today
      { id: 2, date: "2026-11-06T16:59:00.000Z", items: [{ productId: 2, name: "Es Teh Manis", price: 8000, qty: 1 }], total: 8000, refunded: false },
      // Monday 2 Nov, refunded later
      { id: 3, date: "2026-11-02T01:00:00.000Z", items: [{ productId: 3, name: "Cappuccino", price: 25000, qty: 1 }], total: 25000, refunded: true, refundedAt: "2026-11-07T02:00:00.000Z", refundAmount: 25000 },
      // Sunday 1 Nov: this month, last week. Old sale format: no productId, matched by name
      { date: "2026-11-01T00:00:00.000Z", items: [{ name: "Roti Bakar", price: 18000, qty: 1 }], total: 18000 },
      // 23:59:59 on 31 Oct in Jakarta: last month. Its product no longer exists
      { id: 5, date: "2026-10-31T16:59:59.000Z", items: [{ productId: 99, name: "Deleted item", price: 12000, qty: 1 }], total: 12000, refunded: false },
    ],
    ingredients: [
      { id: 1, name: "Biji Kopi", unit: "g", cost: 200, stock: 450 },
      { id: 2, name: "Susu", unit: "ml", cost: 20, stock: 0 },
    ],
    expenses: [
      { id: 1, date: "2026-11-07", category: "Rent", description: "November rent", amount: 100000 },
      { id: 2, date: "2026-11-07", category: "Purchases", description: "PO", amount: 50000, purchaseOrderId: 1 },
      { id: 3, date: "2026-10-31", category: "Salary", description: "October", amount: 999 },
    ],
    waste: [
      { id: 1, date: "2026-11-07", ingredientId: 1, ingredientName: "Biji Kopi", unit: "g", qty: 75, reason: "spilled", cost: 1500 },
      { id: 2, date: "2026-11-01", ingredientId: 2, ingredientName: "Susu", unit: "ml", qty: 25, reason: "expired", cost: 500 },
    ],
    purchaseOrders: [{ id: 1, date: "2026-11-07", supplierName: "Toko", lines: [], grandTotal: 50000 }],
  };
}

function setup() {
  const db = openDatabase(":memory:");
  return { db, app: createApp({ db, config }) };
}
function sync(app, body, origin = "null") {
  return request(app).post("/api/pos-sync").set("Origin", origin).set("Content-Type", "application/json").send(JSON.stringify(body));
}

test("POS sync accepts only the POS page and stores its data", async () => {
  const { db, app } = setup();
  try {
    const preflight = await request(app).options("/api/pos-sync")
      .set("Origin", "null").set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type").set("Access-Control-Request-Private-Network", "true")
      .expect(204);
    assert.equal(preflight.headers["access-control-allow-origin"], "null");
    assert.equal(preflight.headers["access-control-allow-private-network"], "true");
    assert.match(preflight.headers["access-control-allow-headers"], /Content-Type/i);

    const body = { sourceId: "browser-aaaa-1111", changedAt: "2026-11-07T05:59:00.000Z", data: fixture() };
    await sync(app, body, "https://evil.example").expect(403);
    await request(app).post("/api/pos-sync").set("Origin", "null").set("Content-Type", "text/plain").send(JSON.stringify(body)).expect(415);
    const bad = await sync(app, { sourceId: "x", changedAt: "yesterday", data: {} }).expect(400);
    assert.equal(bad.body.error.code, "VALIDATION_ERROR");
    assert.equal(bad.headers["access-control-allow-origin"], "null");   // the page can read why

    const ok = await sync(app, body).expect(200);
    assert.equal(ok.headers["access-control-allow-origin"], "null");
    assert.equal(ok.body.data.received, true);
    const row = db.prepare("SELECT origin, changed_at, snapshot_json FROM pos_sync_sources WHERE source_id = ?").get("browser-aaaa-1111");
    assert.equal(row.origin, "null");
    assert.equal(row.changed_at, "2026-11-07T05:59:00.000Z");
    assert.equal(JSON.parse(row.snapshot_json).sales.length, 5);

    // A page served by the backend, and a snapshot larger than the 64 kb other routes accept
    const many = fixture();
    for (let i = 0; i < 1500; i += 1) many.sales.push({ id: 100 + i, date: "2026-11-05T03:00:00.000Z", items: [{ productId: 4, name: "Roti Bakar", price: 18000, qty: 1 }], total: 18000 });
    await sync(app, { sourceId: "browser-bbbb-2222", changedAt: "2026-11-07T05:00:00+07:00", data: many }, "http://127.0.0.1:3001").expect(200);
    assert.equal(db.prepare("SELECT changed_at FROM pos_sync_sources WHERE source_id = ?").get("browser-bbbb-2222").changed_at, "2026-11-06T22:00:00.000Z");
    // Other API routes keep their small limit
    await request(app).post("/api/auth/login").send({ email: "a@b.test", password: "x".repeat(70000) }).expect(413);
  } finally { db.close(); }
});

test("Dashboard maths: Jakarta day boundaries, refunds, COGS, expenses and waste match app.js", () => {
  const data = fixture();
  const today = calculateDashboard(data, periodFor({ kind: "today" }, TZ, NOW), TZ);
  assert.deepEqual(
    [today.totalSales, today.orders, today.refunded, today.netSales, today.averageOrder, today.cogs, today.missingCostItems, today.grossProfit, today.expenses, today.waste, today.estimatedProfit, today.purchases],
    [30000, 1, 0, 30000, 30000, 6000, 0, 24000, 100000, 1500, -77500, 50000],
  );
  const week = calculateDashboard(data, periodFor({ kind: "week" }, TZ, NOW), TZ);
  assert.deepEqual(
    [week.totalSales, week.orders, week.refunded, week.netSales, week.averageOrder, week.cogs, week.missingCostItems, week.grossProfit, week.waste, week.estimatedProfit],
    [63000, 2, 25000, 38000, 19000, 6000, 1, 32000, 1500, -69500],
  );
  const month = calculateDashboard(data, periodFor({ kind: "month" }, TZ, NOW), TZ);
  assert.deepEqual(
    [month.totalSales, month.orders, month.refunded, month.netSales, month.cogs, month.missingCostItems, month.grossProfit, month.waste, month.estimatedProfit],
    [81000, 3, 25000, 56000, 11000, 1, 45000, 2000, -57000],
  );
  assert.equal(formatRupiah(month.averageOrder), "Rp 18.666,67");    // same rounding as the Dashboard
  assert.equal(formatRupiah(-57000), "Rp -57.000");
  const october31 = calculateDashboard(data, periodFor({ kind: "custom", from: "2026-10-31", to: "2026-10-31" }, TZ, NOW), TZ);
  assert.deepEqual([october31.totalSales, october31.orders, october31.missingCostItems, october31.expenses], [12000, 1, 1, 999]);

  assert.equal(periodLabel(periodFor({ kind: "month" }, TZ, NOW), TZ), "This Month · 1 Nov 2026 to 30 Nov 2026");
  assert.equal(periodLabel(periodFor({ kind: "week" }, TZ, NOW), TZ), "This Week · 2 Nov 2026 to 8 Nov 2026");
  assert.deepEqual(parsePeriodArgs(""), { kind: "month" });
  assert.deepEqual(parsePeriodArgs("2026-11-05"), { kind: "custom", from: "2026-11-05", to: "2026-11-05" });
  assert.ok(parsePeriodArgs("2026-02-30").error);
  assert.ok(parsePeriodArgs("2026-11-07 2026-11-01").error);
});

test("Telegram commands report the newest POS data with Dashboard periods", async () => {
  const { db, app } = setup();
  const sent = [];
  try {
    const service = createTelegramService({
      db,
      config: { TELEGRAM_BOT_TOKEN: "unit-test-token-never-log", telegramAllowedChatIds: ["998877"], REPORT_TIMEZONE: TZ },
      fetchImpl: async (url, options) => {
        assert.ok(String(url).startsWith("https://api.telegram.org/botunit-test-token-never-log/"));
        sent.push(JSON.parse(options.body).text);
        return { ok: true, json: async () => ({ ok: true, result: {} }) };
      },
      clock: () => NOW,
    });
    let id = 1;
    const ask = async (text) => { await service.handleUpdate({ update_id: id++, message: { text, chat: { id: 998877 } } }); return sent[sent.length - 1]; };

    assert.match(await ask("/sales"), /No POS data has reached the backend yet/);

    // An old browser with only sample data, and the real POS browser
    const sample = fixture();
    sample.sales = []; sample.expenses = []; sample.waste = []; sample.purchaseOrders = [];
    await sync(app, { sourceId: "real-pos-browser", changedAt: "2026-11-07T05:59:00.000Z", data: fixture() }).expect(200);
    await sync(app, { sourceId: "sample-browser-1", changedAt: "1970-01-01T00:00:00.000Z", data: sample }, "http://127.0.0.1:3001").expect(200);

    const salesMonth = await ask("/sales");
    assert.match(salesMonth, /^🧾 Sales · This Month · 1 Nov 2026 to 30 Nov 2026/);
    assert.match(salesMonth, /Total sales: Rp 81\.000\nOrders: 3\nAverage order value: Rp 18\.666,67\nRefunded: Rp 25\.000\nNet sales: Rp 56\.000/);
    assert.match(salesMonth, /1\. Kopi Hitam — 2/);
    assert.match(salesMonth, /Data: POS opened from disk \(index\.html\), last change 7 Nov 2026/);

    const salesToday = await ask("/sales today");
    assert.match(salesToday, /Today · 7 Nov 2026 to 7 Nov 2026/);
    assert.match(salesToday, /Total sales: Rp 30\.000\nOrders: 1/);

    const report = await ask("/report week");
    assert.match(report, /This Week · 2 Nov 2026 to 8 Nov 2026/);
    assert.match(report, /COGS: Rp 6\.000\n  1 sold item\(s\) had no recipe or cost and were counted as Rp 0\./);
    assert.match(report, /Operating expenses: Rp 100\.000\nWaste cost: Rp 1\.500\nEstimated profit: Rp -69\.500/);
    assert.match(report, /Low stock: 1 product\(s\), 1 empty ingredient\(s\)/);

    assert.match(await ask("/income 2026-10-31"), /Custom range · 31 Okt 2026 to 31 Okt 2026[\s\S]*Operating expenses: Rp 999/);
    assert.match(await ask("/stock"), /⚠️ Es Teh Manis: 5 \(low at 5\)[\s\S]*• Biji Kopi: 450 g[\s\S]*⚠️ Susu: 0 ml/);
    const low = await ask("/lowstock");
    assert.doesNotMatch(low, /Kopi Hitam/);
    assert.match(await ask("/sales yesterday"), /Unknown period/);
    assert.match(await ask("/start"), /Commands: \/sales, \/report, \/income, \/stock, \/lowstock/);

    // A newer change in another browser takes over
    const other = fixture();
    other.sales = [{ id: 1, date: "2026-11-07T05:30:00.000Z", items: [{ productId: 4, name: "Roti Bakar", price: 18000, qty: 1 }], total: 18000, refunded: false }];
    await sync(app, { sourceId: "sample-browser-1", changedAt: "2026-11-07T05:59:30.000Z", data: other }, "http://127.0.0.1:3001").expect(200);
    const switched = await ask("/sales today");
    assert.match(switched, /Total sales: Rp 18\.000/);
    assert.match(switched, /Data: POS at http:\/\/127\.0\.0\.1:3001/);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_report_requests WHERE status = 'delivered'").get().n, id - 1);
    assert.ok(sent.every((text) => !text.includes("unit-test-token-never-log")));
  } finally { db.close(); }
});
