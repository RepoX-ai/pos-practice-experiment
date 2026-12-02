/* The pos-practice Dashboard, recalculated on the server for Telegram.

   Every rule here is copied from the frontend app.js so the bot shows exactly
   the numbers the Dashboard shows:
     getPeriod      -> periodFor        (Today, This Week, This Month, Custom)
     inPeriod/toDate-> inPeriod/toTime  (date-only texts are local midnight)
     calculateDashboard, unitCost, recipeCost, productForSaleItem
     formatRupiah, formatDay, the "qty <= threshold" low-stock rule
   The one difference: the browser uses the PC's own clock, the bot uses
   REPORT_TIMEZONE (Asia/Jakarta). The POS PC runs on UTC+7, so they agree.
   If you change a formula in app.js, change it here too. */

// Same choice as <option value="month" selected> on the Dashboard.
const DEFAULT_PERIOD = "month";
const PERIOD_NAMES = { today: "Today", week: "This Week", month: "This Month", custom: "Custom range" };
const SAMPLE_STOCK = { qty: 20, threshold: 5 };   // app.js getStock() default

/* ---------- dates in the report time zone ---------- */

function partsIn(timeZone, ms) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms)).reduce((out, part) => { out[part.type] = Number(part.value); return out; }, {});
}

// "2026-11-07" -> the UTC time of 00:00 on that day in timeZone (milliseconds)
function zonedMidnight(timeZone, dateText) {
  const [year, month, day] = String(dateText).split("-").map(Number);
  const desired = Date.UTC(year, month - 1, day);
  let guess = desired;
  for (let i = 0; i < 3 && Number.isFinite(guess); i += 1) {
    const f = partsIn(timeZone, guess);
    guess += desired - Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  }
  return guess;
}

// The calendar date ("2026-11-07") in timeZone at a moment
function dateIn(timeZone, ms) {
  const f = partsIn(timeZone, ms);
  return `${f.year}-${String(f.month).padStart(2, "0")}-${String(f.day).padStart(2, "0")}`;
}

function shiftDate(dateText, days) {
  const [year, month, day] = dateText.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function isCalendarDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  return shiftDate(text, 0) === text;   // rejects 2026-02-30 and similar
}

// app.js getPeriod(): start is included, end is the first moment AFTER the period
function periodFor(spec, timeZone, now) {
  const today = dateIn(timeZone, now.getTime());
  let startDate = today;
  let endDate = shiftDate(today, 1);
  if (spec.kind === "week") {
    const daysSinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
    startDate = shiftDate(today, -daysSinceMonday);
    endDate = shiftDate(startDate, 7);
  }
  if (spec.kind === "month") {
    const [year, month] = today.split("-").map(Number);
    startDate = `${today.slice(0, 7)}-01`;
    endDate = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
  }
  if (spec.kind === "custom") {
    startDate = spec.from || "2000-01-01";                      // empty = no limit
    endDate = spec.to ? shiftDate(spec.to, 1) : shiftDate(today, 1);
  }
  return {
    kind: spec.kind,
    start: zonedMidnight(timeZone, startDate),
    end: zonedMidnight(timeZone, endDate),
  };
}

// app.js toDate(): "YYYY-MM-DD" is local midnight, anything else is a full date-time
function toTime(text, timeZone) {
  if (!text) return 0;
  if (typeof text === "string" && text.length === 10) return zonedMidnight(timeZone, text);
  return new Date(text).getTime();
}

function inPeriod(text, period, timeZone) {
  const time = toTime(text, timeZone);
  return time >= period.start && time < period.end;
}

/* ---------- the Dashboard numbers (app.js calculateDashboard) ---------- */

function listOf(value) { return Array.isArray(value) ? value : []; }

function calculateDashboard(data, period, timeZone) {
  const products = listOf(data.products);
  const ingredients = listOf(data.ingredients);
  const findProduct = (id) => products.find((product) => product.id === id);
  const findIngredient = (id) => ingredients.find((ingredient) => ingredient.id === id);
  const productForSaleItem = (item) => (item.productId !== undefined
    ? findProduct(item.productId)
    : products.find((product) => product.name === item.name));
  const recipeCost = (product) => {
    let total = 0;
    for (const line of product.recipe || []) {
      const ingredient = findIngredient(line.ingredientId);
      if (ingredient) total += line.qty * ingredient.cost;
    }
    return total;
  };
  const unitCost = (product) => {
    if (!product) return null;
    if (product.recipe && product.recipe.length > 0) return recipeCost(product);
    if (typeof product.cost === "number") return product.cost;
    return null;
  };

  const result = {
    totalSales: 0, orders: 0, refunded: 0, cogs: 0, missingCostItems: 0,
    expenses: 0, waste: 0, purchases: 0,
  };
  const sold = new Map();   // for the "top products" list (not on the Dashboard)

  for (const sale of listOf(data.sales)) {
    if (!inPeriod(sale.date, period, timeZone)) continue;
    result.totalSales += sale.total;

    if (sale.refunded) {
      result.refunded += sale.total;
      continue;                                  // refunded sales count for nothing else
    }

    result.orders += 1;
    for (const item of listOf(sale.items)) {
      const cost = unitCost(productForSaleItem(item));
      if (cost === null) {
        result.missingCostItems += item.qty;     // no recipe and no cost -> counted as 0
      } else {
        result.cogs += cost * item.qty;
      }
      sold.set(item.name, (sold.get(item.name) || 0) + item.qty);
    }
  }

  for (const expense of listOf(data.expenses)) {
    if (inPeriod(expense.date, period, timeZone) && expense.category !== "Purchases") {
      result.expenses += expense.amount;
    }
  }
  for (const entry of listOf(data.waste)) {
    if (inPeriod(entry.date, period, timeZone)) result.waste += entry.cost;
  }
  for (const order of listOf(data.purchaseOrders)) {
    if (inPeriod(order.date, period, timeZone)) result.purchases += order.grandTotal;
  }

  result.netSales        = result.totalSales - result.refunded;
  result.averageOrder    = result.orders > 0 ? result.netSales / result.orders : 0;
  result.grossProfit     = result.netSales - result.cogs;
  result.estimatedProfit = result.grossProfit - result.expenses - result.waste;
  result.topProducts = [...sold.entries()]
    .map(([name, qty]) => ({ name, qty }))
    .sort((a, b) => b.qty - a.qty || String(a.name).localeCompare(String(b.name)))
    .slice(0, 5);
  return result;
}

/* ---------- stock (app.js renderProducts / renderIngredients) ---------- */

function stockLists(data) {
  const stock = data.stock && typeof data.stock === "object" ? data.stock : {};
  const products = listOf(data.products).map((product) => {
    const record = stock[product.id] || SAMPLE_STOCK;
    return { name: product.name, qty: record.qty, threshold: record.threshold, low: record.qty <= record.threshold };
  });
  // Ingredients have no low-stock threshold in the POS; 0 or below means empty.
  const ingredients = listOf(data.ingredients).map((ingredient) => ({
    name: ingredient.name, unit: ingredient.unit, stock: ingredient.stock, empty: ingredient.stock <= 0,
  }));
  return { products, ingredients };
}

/* ---------- text for Telegram ---------- */

function formatRupiah(amount) {               // identical to app.js
  return "Rp " + amount.toLocaleString("id-ID", { maximumFractionDigits: 2 });
}

function formatDay(ms, timeZone) {            // app.js formatDay, in the report time zone
  return new Date(ms).toLocaleDateString("id-ID", { dateStyle: "medium", timeZone });
}

function periodLabel(period, timeZone) {      // same text as the Dashboard's period label
  return `${PERIOD_NAMES[period.kind]} · ${formatDay(period.start, timeZone)} to ${formatDay(period.end - 1, timeZone)}`;
}

// "/sales", "/sales today", "/sales week", "/sales 2026-11-05", "/sales 2026-11-01 2026-11-07"
function parsePeriodArgs(args) {
  const words = String(args || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: DEFAULT_PERIOD };
  if (words.length === 1 && ["today", "week", "month"].includes(words[0])) return { kind: words[0] };
  if (words.length <= 2 && words.every(isCalendarDate)) {
    const from = words[0];
    const to = words[1] || words[0];             // one date = just that day
    if (from > to) return { error: "The first date must not be after the second one." };
    return { kind: "custom", from, to };
  }
  return { error: "Unknown period. Use today, week, month, one date like 2026-11-05, or two dates like 2026-11-01 2026-11-07." };
}

function sourceLine(snapshot, timeZone) {
  const where = snapshot.origin === "null" ? "POS opened from disk (index.html)"
    : snapshot.origin === "unknown" ? "POS (unknown page)" : `POS at ${snapshot.origin}`;
  const when = new Date(snapshot.changedAt).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone });
  return `Data: ${where}, last change ${when} (${timeZone})`;
}

function latestSnapshot(db) {
  const row = db.prepare(`SELECT origin, changed_at AS changedAt, received_at AS receivedAt, snapshot_json AS json
    FROM pos_sync_sources ORDER BY changed_at DESC, received_at DESC LIMIT 1`).get();
  if (!row) return null;
  return { origin: row.origin, changedAt: row.changedAt, receivedAt: row.receivedAt, data: JSON.parse(row.json) };
}

const NO_DATA = "No POS data has reached the backend yet. Open the POS page (index.html) while the backend is running; it sends its data within a few seconds.";

function helpText() {
  return "POS reports use the same numbers as the Dashboard.\n"
    + "Commands: /sales, /report, /income, /stock, /lowstock\n"
    + "Period (default This Month, like the Dashboard): add today, week, month, one date like 2026-11-05, or two dates like 2026-11-01 2026-11-07.\n"
    + "Example: /sales today";
}

function posReport(db, command, args, { timeZone = "Asia/Jakarta", now = new Date() } = {}) {
  if (command === "start") return helpText();
  const snapshot = latestSnapshot(db);
  if (!snapshot) return NO_DATA;
  const footer = sourceLine(snapshot, timeZone);

  if (command === "stock" || command === "lowstock") {
    const { products, ingredients } = stockLists(snapshot.data);
    const onlyLow = command === "lowstock";
    const productRows = products.filter((row) => !onlyLow || row.low);
    const ingredientRows = ingredients.filter((row) => !onlyLow || row.empty);
    if (onlyLow && productRows.length === 0 && ingredientRows.length === 0) {
      return `✅ No product is at or below its low-stock threshold, and no ingredient is empty.\n\n${footer}`;
    }
    const lines = [onlyLow ? "⚠️ Low stock" : "📦 Stock"];
    if (productRows.length) {
      lines.push("", "Products (low when stock ≤ threshold)");
      for (const row of productRows) lines.push(`${row.low ? "⚠️" : "•"} ${row.name}: ${row.qty} (low at ${row.threshold})`);
    }
    if (ingredientRows.length) {
      lines.push("", "Ingredients (⚠️ = 0 or below)");
      for (const row of ingredientRows) lines.push(`${row.empty ? "⚠️" : "•"} ${row.name}: ${row.stock} ${row.unit}`);
    }
    lines.push("", footer);
    return lines.join("\n");
  }

  const spec = parsePeriodArgs(args);
  if (spec.error) return `${spec.error}\n\n${helpText()}`;
  const period = periodFor(spec, timeZone, now);
  const n = calculateDashboard(snapshot.data, period, timeZone);
  const cogsNote = n.missingCostItems > 0
    ? `\n  ${n.missingCostItems} sold item(s) had no recipe or cost and were counted as Rp 0.` : "";
  const header = (icon, title) => `${icon} ${title} · ${periodLabel(period, timeZone)}`;

  if (command === "sales") {
    const top = n.topProducts.length
      ? n.topProducts.map((item, i) => `${i + 1}. ${item.name} — ${item.qty}`).join("\n")
      : "No sales that were not refunded.";
    return [
      header("🧾", "Sales"),
      `Total sales: ${formatRupiah(n.totalSales)}`,
      `Orders: ${n.orders}`,
      `Average order value: ${formatRupiah(n.averageOrder)}`,
      `Refunded: ${formatRupiah(n.refunded)}`,
      `Net sales: ${formatRupiah(n.netSales)}`,
      "", "Top products (qty, refunds excluded)", top,
      "", footer,
    ].join("\n");
  }
  if (command === "income") {
    return [
      header("💰", "Income"),
      `Net sales: ${formatRupiah(n.netSales)}`,
      `COGS: ${formatRupiah(n.cogs)}${cogsNote}`,
      `Gross profit: ${formatRupiah(n.grossProfit)}`,
      `Operating expenses: ${formatRupiah(n.expenses)}`,
      `Waste cost: ${formatRupiah(n.waste)}`,
      `Estimated profit: ${formatRupiah(n.estimatedProfit)}`,
      "", footer,
    ].join("\n");
  }
  // "report": every Dashboard card, plus low-stock counts
  const { products, ingredients } = stockLists(snapshot.data);
  return [
    header("📊", "POS report"),
    `Total sales: ${formatRupiah(n.totalSales)}`,
    `Orders: ${n.orders}`,
    `Average order value: ${formatRupiah(n.averageOrder)}`,
    `Refunded: ${formatRupiah(n.refunded)}`,
    `Net sales: ${formatRupiah(n.netSales)}`,
    `COGS: ${formatRupiah(n.cogs)}${cogsNote}`,
    `Gross profit: ${formatRupiah(n.grossProfit)}`,
    `Operating expenses: ${formatRupiah(n.expenses)}`,
    `Waste cost: ${formatRupiah(n.waste)}`,
    `Estimated profit: ${formatRupiah(n.estimatedProfit)}`,
    `Purchase orders (info only): ${formatRupiah(n.purchases)}`,
    `Low stock: ${products.filter((row) => row.low).length} product(s), ${ingredients.filter((row) => row.empty).length} empty ingredient(s)`,
    "", footer,
  ].join("\n");
}

module.exports = {
  DEFAULT_PERIOD, posReport, calculateDashboard, periodFor, parsePeriodArgs, stockLists,
  formatRupiah, periodLabel, latestSnapshot, zonedMidnight,
};
