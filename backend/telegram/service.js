const TELEGRAM_MESSAGE_LIMIT = 4096;
const { posReport } = require("../pos-sync/dashboard");

function localDayRange(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return localDateRange(timeZone, date);
}

function localDateRange(timeZone, date) {
  // Find the UTC instant for local midnight without assuming the timezone's offset.
  function localMidnightUtc(dayText) {
    const [year, month, day] = dayText.split("-").map(Number);
    const target = Date.UTC(year, month - 1, day);
    let guess = target;
    for (let i = 0; i < 3; i += 1) {
      // Use parts for a stable correction across host operating-system timezones.
      const fields = new Intl.DateTimeFormat("en-US", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      }).formatToParts(guess).reduce((out, part) => { out[part.type] = part.value; return out; }, {});
      const represented = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day), Number(fields.hour), Number(fields.minute), Number(fields.second));
      const desired = Date.UTC(year, month - 1, day, 0, 0, 0);
      guess += desired - represented;
    }
    return new Date(guess).toISOString();
  }
  const [year, month, day] = date.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  return { date, start: localMidnightUtc(date), end: localMidnightUtc(tomorrow) };
}

function formatIdr(value) {
  return "Rp " + new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 }).format(Math.round(Number(value || 0)));
}

function splitTelegramText(input, limit = TELEGRAM_MESSAGE_LIMIT) {
  const text = String(input || "");
  const chunks = [];
  let current = "";
  let size = 0;
  for (const character of text) {
    if (size === limit) { chunks.push(current); current = ""; size = 0; }
    current += character;
    size += 1;
  }
  if (current || chunks.length === 0) chunks.push(current);
  return chunks;
}

function createTelegramService({ db, config, fetchImpl = fetch, clock = () => new Date() }) {
  const allowedChats = new Set((config.telegramAllowedChatIds || []).map(String));
  let polling = false;
  let stopped = false;
  let pollPromise = null;
  let activeController = null;

  function record(update, command, authorized, status, errorCode = null, messageCount = 0) {
    const updateId = Number(update.update_id);
    const chatId = String(update.message?.chat?.id ?? "unknown");
    const createdAt = new Date(clock()).toISOString();
    const inserted = db.prepare(`INSERT OR IGNORE INTO telegram_report_requests
      (update_id, chat_id, command, authorized, status, message_count, error_code, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(updateId, chatId, command, authorized ? 1 : 0, status, messageCount, errorCode, createdAt,
        status === "received" ? null : createdAt);
    return inserted.changes === 1;
  }

  function finish(updateId, status, errorCode = null, messageCount = 0) {
    db.prepare("UPDATE telegram_report_requests SET status=?, message_count=?, error_code=?, completed_at=? WHERE update_id=?")
      .run(status, messageCount, errorCode, new Date(clock()).toISOString(), Number(updateId));
  }

  async function telegramCall(method, payload, timeoutMs = 15000) {
    if (!config.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_NOT_CONFIGURED");
    const controller = new AbortController();
    activeController = controller;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      try {
        response = await fetchImpl(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/${method}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(payload), signal: controller.signal,
        });
      } catch (error) {
        error.uncertain = true;
        throw error;
      }
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        const error = new Error("TELEGRAM_API_ERROR");
        error.code = body?.error_code || response.status;
        error.retryable = error.code === 429 || Number(error.code) >= 500;
        error.retryAfterSeconds = body?.parameters?.retry_after;
        throw error;
      }
      return body.result;
    } finally {
      clearTimeout(timeout);
      if (activeController === controller) activeController = null;
    }
  }

  async function sendText(chatId, text) {
    const chunks = splitTelegramText(text);
    for (let i = 0; i < chunks.length; i += 1) {
      try { await telegramCall("sendMessage", { chat_id: chatId, text: chunks[i] }); }
      catch (error) { error.deliveredMessages = i; throw error; }
    }
    return chunks.length;
  }

  async function sendChunk(chatId, text) {
    if (Array.from(String(text)).length > TELEGRAM_MESSAGE_LIMIT) throw new Error("TELEGRAM_MESSAGE_TOO_LONG");
    return telegramCall("sendMessage", { chat_id: chatId, text });
  }

  // Chat commands report the POS page's own data (sent by pos-sync.js), with
  // the Dashboard's formulas, periods and refund rule: see pos-sync/dashboard.js.
  function makeReport(command, args = "") {
    return posReport(db, command, args, { timeZone: config.REPORT_TIMEZONE || "Asia/Jakarta", now: new Date(clock()) });
  }

  async function handleUpdate(update) {
    const message = update?.message;
    const text = typeof message?.text === "string" ? message.text.trim() : "";
    const match = text.match(/^\/(start|stock|sales|income|report|lowstock)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i);
    if (!update?.update_id) return;
    if (!message?.chat?.id || !match) {
      record(update, "ignored", false, "ignored");
      return;
    }
    const command = match[1].toLowerCase();
    const chatId = String(message.chat.id);
    const authorized = allowedChats.has(chatId);
    const claimed = record(update, command, authorized, authorized ? "received" : "unauthorized", authorized ? null : "UNAUTHORIZED_CHAT");
    if (!claimed) return;
    if (!authorized) {
      try {
        const count = await sendText(chatId, "This chat is not authorized to access Café POS reports.");
        finish(update.update_id, "unauthorized", "UNAUTHORIZED_CHAT", count);
      } catch (error) { finish(update.update_id, "failed", "UNAUTHORIZED_DELIVERY_FAILED", error.deliveredMessages || 0); }
      return;
    }
    try {
      const args = text.slice(match[0].length).trim();   // e.g. "today" in "/sales today"
      const textToSend = makeReport(command, args);
      const count = await sendText(chatId, textToSend);
      finish(update.update_id, "delivered", null, count);
    } catch (error) {
      const code = error?.name === "AbortError" ? "TELEGRAM_TIMEOUT" : (error?.code || "DELIVERY_FAILED");
      finish(update.update_id, "failed", String(code).slice(0, 80), error?.deliveredMessages || 0);
    }
  }

  async function pollOnce() {
    const offsetRow = db.prepare("SELECT MAX(update_id) AS lastId FROM telegram_report_requests").get();
    const offset = Number(offsetRow.lastId || 0) + 1;
    const updates = await telegramCall("getUpdates", { offset, timeout: 20, allowed_updates: ["message"] }, 25000);
    for (const update of updates) await handleUpdate(update);
  }

  async function loop() {
    if (polling || stopped || !config.TELEGRAM_BOT_TOKEN || allowedChats.size === 0) return;
    polling = true;
    while (!stopped) {
      try { await pollOnce(); }
      catch { if (!stopped) await new Promise((resolve) => setTimeout(resolve, 3000)); }
    }
    polling = false;
  }

  return {
    enabled: Boolean(config.TELEGRAM_BOT_TOKEN && allowedChats.size),
    handleUpdate,
    sendText,
    sendChunk,
    start() { stopped = false; pollPromise = loop(); return this.enabled; },
    async stop() { stopped = true; if (activeController) activeController.abort(); await pollPromise; },
    makeReport,
  };
}

module.exports = { createTelegramService, formatIdr, localDayRange, localDateRange, splitTelegramText };
