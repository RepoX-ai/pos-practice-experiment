const crypto = require("node:crypto");
const { formatIdr, localDayRange, localDateRange, splitTelegramText } = require("./service");

function localDate(timeZone, date) {
  const fields = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).reduce((out, part) => { out[part.type] = part.value; return out; }, {});
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function shiftDate(dateText, days) {
  const [year, month, day] = dateText.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function weekBounds(timeZone, now = new Date()) {
  const today = localDate(timeZone, now);
  const [year, month, day] = today.split("-").map(Number);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const daysSinceMonday = (dow + 6) % 7;
  const thisMonday = shiftDate(today, -daysSinceMonday);
  const previousMonday = shiftDate(thisMonday, -7);
  return {
    startDate: previousMonday,
    endDate: thisMonday,
    ...{ start: localDateRange(timeZone, previousMonday).start, end: localDateRange(timeZone, thisMonday).start },
  };
}

function dayWindow(timeZone, now) {
  const day = localDayRange(timeZone, now);
  return { start: day.start, end: day.end, startDate: day.date, endDate: shiftDate(day.date, 1) };
}

function financialFacts(db, range) {
  return db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN status='completed' THEN total ELSE 0 END),0) AS revenue,
    COALESCE(SUM(CASE WHEN status='refunded' THEN total ELSE 0 END),0) AS refunded,
    COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS transactions,
    COALESCE(SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END),0) AS refunds,
    COALESCE((SELECT SUM(si.cogs_total) FROM sale_items si JOIN sales sx ON sx.id=si.sale_id
      WHERE sx.status='completed' AND sx.created_at>=? AND sx.created_at<?),0) AS cogs
    FROM sales WHERE created_at>=? AND created_at<?`).get(range.start, range.end, range.start, range.end);
}

function lowStock(db) {
  return db.prepare(`SELECT id,name,quantity,unit,minimum_quantity AS minimum FROM inventory_items
    WHERE active=1 AND quantity<=minimum_quantity ORDER BY quantity ASC,name`).all();
}

function composeReport(db, reportType, timeZone, now = new Date(), incident = null) {
  if (reportType === "low_stock") {
    if (!incident) {
      const items = lowStock(db);
      if (!items.length) return "✅ LOW STOCK REPORT\nNo active low-stock items in the verified inventory data.";
      return `🚨 LOW STOCK REPORT\n${items.slice(0, 50).map((item) => {
        const needed = Math.max(0, Number((item.minimum - item.quantity).toFixed(6)));
        return `• ${item.name}: ${item.quantity} ${item.unit} (minimum ${item.minimum} ${item.unit}). Recommended: restock ${needed} ${item.unit} to reach minimum.`;
      }).join("\n")}${items.length > 50 ? `\n…and ${items.length - 50} more.` : ""}`;
    }
    const restockAmount = Math.max(0, Number((incident.minimum_at_alert - incident.quantity_at_alert).toFixed(6)));
    return `🚨 LOW STOCK ALERT\n${incident.item_name}: ${incident.quantity_at_alert} ${incident.unit} remaining (minimum ${incident.minimum_at_alert} ${incident.unit}).\nRecommended action: add at least ${restockAmount} ${incident.unit} to reach the saved minimum.`;
  }
  const range = reportType === "weekly" ? weekBounds(timeZone, now) : dayWindow(timeZone, now);
  const facts = financialFacts(db, range);
  const cogsKnown = db.prepare(`SELECT COALESCE(SUM(CASE WHEN si.cogs_known=0 THEN si.quantity ELSE 0 END),0) AS missing
    FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.status='completed' AND s.created_at>=? AND s.created_at<?`)
    .get(range.start, range.end).missing;
  const profit = facts.revenue - facts.cogs;
  const label = reportType === "weekly"
    ? `${range.startDate} to ${shiftDate(range.endDate, -1)}`
    : range.startDate;
  const inventory = db.prepare(`SELECT id,name,quantity,unit,minimum_quantity AS minimum FROM inventory_items
    WHERE active=1 ORDER BY item_type,name`).all();
  const alerts = inventory.filter((item) => item.quantity <= item.minimum);
  const lines = reportType === "weekly"
    ? db.prepare(`SELECT item_name AS name,unit,movement_type AS type,ROUND(SUM(quantity_change),6) AS quantity,
        COUNT(*) AS movements FROM inventory_item_movements WHERE created_at>=? AND created_at<?
        GROUP BY item_id,item_name,unit,movement_type ORDER BY item_name,type`).all(range.start, range.end)
    : [];
  const bestsellers = db.prepare(`SELECT si.product_name AS name,SUM(si.quantity) AS quantity,
      SUM(si.line_total) AS revenue FROM sale_items si JOIN sales s ON s.id=si.sale_id
      WHERE s.status='completed' AND s.created_at>=? AND s.created_at<?
      GROUP BY si.product_id,si.product_name ORDER BY quantity DESC,name LIMIT 5`).all(range.start, range.end);
  const previousStart = reportType === "weekly" ? localDateRange(timeZone, shiftDate(range.startDate, -7)).start : null;
  const previousEnd = reportType === "weekly" ? range.start : null;
  const previous = reportType === "weekly" ? financialFacts(db, { start: previousStart, end: previousEnd }) : null;
  const linesOut = [
    reportType === "weekly" ? `📅 WEEKLY OPERATIONS · ${label} (${timeZone})` : `☕ DAILY PAYMENT REPORT · ${label} (${timeZone})`,
    `Revenue (completed sales): ${formatIdr(facts.revenue)}`,
    `Refunds: ${formatIdr(facts.refunded)} (${facts.refunds})`,
    `Transactions: ${facts.transactions}`,
    `COGS: ${formatIdr(facts.cogs)}${cogsKnown ? ` · cost missing for ${cogsKnown} item(s)` : ""}`,
    `Gross profit: ${formatIdr(profit)}`,
    `Inventory items: ${inventory.length} · low stock: ${alerts.length}`,
  ];
  if (reportType === "weekly") {
    linesOut.push(`Previous week revenue: ${formatIdr(previous.revenue)} · transactions: ${previous.transactions}`);
    linesOut.push("Inventory changes:");
    linesOut.push(lines.length ? lines.slice(0, 18).map((line) => `• ${line.name}: ${line.type} ${line.quantity > 0 ? "+" : ""}${line.quantity} ${line.unit} (${line.movements} movement(s))`).join("\n") : "• No recorded inventory movements.");
    linesOut.push("Operations recommendations:");
    linesOut.push(alerts.length
      ? alerts.slice(0, 12).map((item) => `• Restock ${item.name}: add at least ${Math.max(0, Number((item.minimum - item.quantity).toFixed(6)))} ${item.unit}.`).join("\n")
      : "• No inventory item is at or below its saved minimum.");
    linesOut.push("Sales performance (verified bestsellers):");
    linesOut.push(bestsellers.length ? bestsellers.map((item, i) => `${i + 1}. ${item.name} — ${item.quantity} sold`).join("\n") : "• No completed sales in this period.");
  } else {
    linesOut.push("Stock balances:");
    linesOut.push(inventory.length ? inventory.slice(0, 30).map((item) => `${item.quantity <= item.minimum ? "⚠️" : "•"} ${item.name}: ${item.quantity} ${item.unit} (min ${item.minimum})`).join("\n") : "• No inventory items recorded.");
    if (inventory.length > 30) linesOut.push(`…${inventory.length - 30} more inventory items.`);
    linesOut.push("Low-stock warnings:");
    linesOut.push(alerts.length ? alerts.slice(0, 15).map((item) => `• ${item.name}: ${item.quantity} ${item.unit} (min ${item.minimum})`).join("\n") : "• None.");
  }
  linesOut.push("AI summaries unavailable; all figures and recommendations above use verified database data.");
  return linesOut.join("\n");
}

function createReportService({ db, config, telegram, clock = () => new Date() }) {
  const timeZone = config.REPORT_TIMEZONE || "Asia/Jakarta";
  const chats = (config.telegramAllowedChatIds || []).map(String);
  const retryLimit = config.REPORT_RETRY_LIMIT || 5;
  const schedulerEnabled = config.REPORT_SCHEDULER_ENABLED === true || config.REPORT_SCHEDULER_ENABLED === "true";
  let timer = null;
  let active = false;
  const activeDeliveries = new Set();

  function queue({ key, type, text, recipients = chats, dueAt = clock() }) {
    if (!recipients.length) throw Object.assign(new Error("No authorized Telegram chat IDs are configured."), { code: "TELEGRAM_RECIPIENTS_MISSING", status: 503 });
    const chunks = splitTelegramText(text);
    const now = new Date(clock()).toISOString();
    const result = db.prepare(`INSERT OR IGNORE INTO telegram_report_runs
      (run_key,report_type,status,report_text,recipients_json,total_parts,due_at,created_at)
      VALUES (?,?,'pending',?,?,?,?,?)`).run(key, type, text, JSON.stringify(recipients), chunks.length, new Date(dueAt).toISOString(), now);
    const row = db.prepare("SELECT id,status FROM telegram_report_runs WHERE run_key=?").get(key);
    return { id: row.id, created: result.changes === 1, status: row.status };
  }

  function prepare(type, now = clock(), manualKey = null) {
    const text = composeReport(db, type, timeZone, now);
    const key = manualKey || `manual-${type}-${crypto.randomUUID()}`;
    return queue({ key, type, text, dueAt: now });
  }

  async function deliverNow(runId) {
    const now = new Date(clock()).toISOString();
    const run = db.prepare("SELECT * FROM telegram_report_runs WHERE id=?").get(runId);
    if (!run || !["pending", "retry_wait"].includes(run.status)) return run;
    const claim = db.prepare(`UPDATE telegram_report_runs SET status='running',attempts=attempts+1,started_at=?,next_attempt_at=NULL
      WHERE id=? AND status IN ('pending','retry_wait')`).run(now, runId);
    if (claim.changes !== 1) return db.prepare("SELECT * FROM telegram_report_runs WHERE id=?").get(runId);
    const recipients = JSON.parse(run.recipients_json);
    const chunks = splitTelegramText(run.report_text);
    const total = recipients.length * chunks.length;
    let cursor = Number(run.delivered_parts);
    while (cursor < total) {
      const chat = recipients[Math.floor(cursor / chunks.length)];
      const part = chunks[cursor % chunks.length];
      try {
        await telegram.sendChunk(chat, part);
        cursor += 1;
        db.prepare("UPDATE telegram_report_runs SET delivered_parts=? WHERE id=?").run(cursor, runId);
      } catch (error) {
        const attempt = Number(run.attempts) + 1;
        const retryable = error.retryable === true;
        if (retryable && attempt < retryLimit) {
          const delay = Math.min(15 * 60_000, (error.retryAfterSeconds || Math.min(60, 2 ** attempt)) * 1000);
          const retryAt = new Date(new Date(clock()).getTime() + delay).toISOString();
          db.prepare("UPDATE telegram_report_runs SET status='retry_wait',next_attempt_at=?,last_error_code=? WHERE id=?")
            .run(retryAt, String(error.code || "TELEGRAM_TEMPORARY_ERROR").slice(0, 80), runId);
        } else {
          const uncertain = error.uncertain === true;
          db.prepare("UPDATE telegram_report_runs SET status=?,last_error_code=?,completed_at=? WHERE id=?")
            .run(uncertain ? "uncertain" : "failed", String(error.code || (uncertain ? "DELIVERY_UNCONFIRMED" : "DELIVERY_FAILED")).slice(0, 80), new Date(clock()).toISOString(), runId);
        }
        return db.prepare("SELECT * FROM telegram_report_runs WHERE id=?").get(runId);
      }
    }
    db.prepare("UPDATE telegram_report_runs SET status='delivered',completed_at=?,last_error_code=NULL WHERE id=?")
      .run(new Date(clock()).toISOString(), runId);
    return db.prepare("SELECT * FROM telegram_report_runs WHERE id=?").get(runId);
  }

  async function deliver(runId) {
    const work = deliverNow(runId);
    activeDeliveries.add(work);
    try { return await work; }
    finally { activeDeliveries.delete(work); }
  }

  function getRun(id) { return db.prepare("SELECT id,run_key AS runKey,report_type AS reportType,status,attempts,delivered_parts AS deliveredParts,total_parts AS totalParts,last_error_code AS errorCode,created_at AS createdAt,completed_at AS completedAt FROM telegram_report_runs WHERE id=?").get(id); }
  function listRuns(limit = 30) {
    return db.prepare(`SELECT id,run_key AS runKey,report_type AS reportType,status,attempts,
      delivered_parts AS deliveredParts,total_parts AS totalParts,last_error_code AS errorCode,
      created_at AS createdAt,completed_at AS completedAt FROM telegram_report_runs ORDER BY id DESC LIMIT ?`).all(limit);
  }

  async function manual(type) {
    if (!telegram.enabled) throw Object.assign(new Error("Telegram bot token and allowed chats must be configured."), { code: "TELEGRAM_NOT_CONFIGURED", status: 503 });
    const run = prepare(type);
    await deliver(run.id);
    return getRun(run.id);
  }

  async function testMessage() {
    if (!telegram.enabled) throw Object.assign(new Error("Telegram bot token and allowed chats must be configured."), { code: "TELEGRAM_NOT_CONFIGURED", status: 503 });
    const key = `manual-test-${crypto.randomUUID()}`;
    const queued = queue({ key, type: "manual", text: "Café POS Telegram delivery test. No business data included.", dueAt: clock() });
    await deliver(queued.id);
    return getRun(queued.id);
  }

  async function paymentCompleted(saleId) {
    if (!schedulerEnabled || !telegram.enabled) return null;
    const report = composeReport(db, "daily", timeZone, clock());
    const queued = queue({ key: `daily-payment-${saleId}`, type: "daily", text: report, dueAt: clock() });
    return deliver(queued.id);
  }

  async function inventoryChanged({ itemId, previousQuantity, quantity }) {
    const item = db.prepare("SELECT id,name,unit,quantity,minimum_quantity AS minimum FROM inventory_items WHERE id=? AND active=1").get(itemId);
    if (!item) return null;
    const now = new Date(clock()).toISOString();
    if (quantity > item.minimum) {
      db.prepare("UPDATE telegram_low_stock_incidents SET status='resolved',resolved_at=? WHERE item_id=? AND status='open'")
        .run(now, itemId);
      return null;
    }
    if (!(previousQuantity > item.minimum && quantity <= item.minimum) || !schedulerEnabled || !telegram.enabled) return null;
    const existing = db.prepare("SELECT id FROM telegram_low_stock_incidents WHERE item_id=? AND status='open'").get(itemId);
    if (existing) return null;
    let runId;
    db.transaction(() => {
      const inserted = db.prepare(`INSERT INTO telegram_low_stock_incidents
        (item_id,item_name,unit,quantity_at_alert,minimum_at_alert,status,opened_at)
        VALUES (?,?,?,?,?,'open',?)`).run(item.id, item.name, item.unit, quantity, item.minimum, now);
      const incident = { id: Number(inserted.lastInsertRowid), item_name: item.name, unit: item.unit, quantity_at_alert: quantity, minimum_at_alert: item.minimum };
      const queued = queue({ key: `low-stock-${incident.id}`, type: "low_stock", text: composeReport(db, "low_stock", timeZone, clock(), incident), dueAt: now });
      runId = queued.id;
      db.prepare("UPDATE telegram_low_stock_incidents SET alert_run_id=? WHERE id=?").run(runId, incident.id);
    })();
    return deliver(runId);
  }

  function lastDueWeekly(now = clock()) {
    const localNow = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now).reduce((out, part) => { out[part.type] = part.value; return out; }, {});
    const today = localDate(timeZone, now);
    const [year, month, day] = today.split("-").map(Number);
    const daysSinceMonday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
    let monday = shiftDate(today, -daysSinceMonday);
    if (daysSinceMonday === 0 && `${localNow.hour}:${localNow.minute}` < "09:00") return null;
    return { periodStart: shiftDate(monday, -7), dueDate: monday };
  }

  async function checkSchedules() {
    if (!schedulerEnabled || !telegram.enabled) return;
    const now = clock();
    const due = lastDueWeekly(now);
    if (due) {
      const weeklyKey = `weekly-${due.periodStart}`;
      const weeklyExists = db.prepare("SELECT id FROM telegram_report_runs WHERE run_key=?").get(weeklyKey);
      if (!weeklyExists) {
        const weeklyReport = composeReport(db, "weekly", timeZone, new Date(localDateRange(timeZone, due.dueDate).start));
        const queued = queue({ key: weeklyKey, type: "weekly", text: weeklyReport, dueAt: localDateRange(timeZone, due.dueDate).start });
        void deliver(queued.id).catch(() => {});
      }
    }
    const pending = db.prepare(`SELECT id FROM telegram_report_runs WHERE status IN ('pending','retry_wait')
      AND due_at<=? AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY id LIMIT 25`)
      .all(new Date(now).toISOString(), new Date(now).toISOString());
    for (const run of pending) void deliver(run.id).catch(() => {});
  }

  function start() {
    if (!schedulerEnabled || !telegram.enabled || active) return false;
    active = true;
    // A restart can happen after Telegram accepted a message but before SQLite saved it.
    // Mark these as uncertain rather than resend and risk a duplicate report.
    db.prepare("UPDATE telegram_report_runs SET status='uncertain',completed_at=?,last_error_code='PROCESS_RESTARTED_DELIVERY_UNCONFIRMED' WHERE status='running'")
      .run(new Date(clock()).toISOString());
    void checkSchedules().catch(() => {});
    timer = setInterval(() => { void checkSchedules().catch(() => {}); }, config.REPORT_SCHEDULER_INTERVAL_MS || 15000);
    return true;
  }

  async function stop() {
    active = false;
    if (timer) clearInterval(timer);
    timer = null;
    await Promise.allSettled(Array.from(activeDeliveries));
  }

  return { start, stop, manual, testMessage, paymentCompleted, inventoryChanged, getRun, listRuns, checkSchedules, composeReport,
    enabled: schedulerEnabled && telegram.enabled };
}

module.exports = { createReportService, composeReport, dayWindow, weekBounds, financialFacts };
