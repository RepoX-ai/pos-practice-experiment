/* =====================================================================
   POS Practice - pos-sync.js
   ---------------------------------------------------------------------
   Sends a copy of this browser's POS data to the backend, so the Telegram
   bot (/sales, /report, /stock, ...) shows the same numbers as the
   Dashboard.

   - It only READS localStorage. app.js works exactly as before.
   - Every 2 seconds it checks whether the POS data changed. If it did,
     it sends the new copy to the backend.
   - If the backend is not running, nothing breaks: the POS keeps saving
     in localStorage and this file tries again 30 seconds later. (The
     browser console then shows a failed request; that is expected.)

   Everything is wrapped in a function, so the names below cannot clash
   with the names in app.js (app.js also has a KEYS constant, for example).
   ===================================================================== */
(function () {
  // Where the backend runs: the same port as PORT in backend/.env
  const BACKEND_PORT = "3001";
  const BACKEND      = "http://127.0.0.1:" + BACKEND_PORT;

  // A page served by the backend itself talks to it with a short address;
  // a page opened from disk (file://) needs the full address.
  const servedByBackend = location.protocol.startsWith("http") && location.port === BACKEND_PORT;
  const SYNC_URL = (servedByBackend ? "" : BACKEND) + "/api/pos-sync";

  const CHECK_EVERY_MS = 2000;     // how often to look for changes
  const RETRY_AFTER_MS = 30000;    // how long to wait after a failed send

  // The lists the Dashboard uses (same localStorage keys as app.js)
  const DATA_KEYS = {
    products:       "pos-practice-products",
    stock:          "pos-practice-stock",
    sales:          "pos-practice-sales",
    ingredients:    "pos-practice-ingredients",
    expenses:       "pos-practice-expenses",
    waste:          "pos-practice-waste",
    purchaseOrders: "pos-practice-purchase-orders",
  };
  const HISTORY_KEY = "pos-practice-stock-history";   // only its dates are read
  const STATE_KEY   = "pos-practice-sync-state";      // this file's own notes

  let lastSentText = null;   // the data the backend already has
  let retryAt      = 0;      // do not try again before this time (ms)
  let sending      = false;
  let warned       = false;  // show the "could not send" warning only once

  // ---- small helpers -------------------------------------------------
  function read(key) {
    try { return localStorage.getItem(key); } catch (error) { return null; }
  }
  function parse(text, fallback) {
    try {
      const value = JSON.parse(text);
      return value === null || value === undefined ? fallback : value;
    } catch (error) { return fallback; }
  }
  // All POS data as one piece of text, to notice changes quickly
  function currentText() {
    return Object.values(DATA_KEYS).map((key) => read(key) || "").join("\u0000");
  }
  // A short "fingerprint" of that text, to remember it between visits
  function fingerprint(text) {
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return hash.toString(36) + "-" + text.length;
  }
  function newSourceId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    return "pos-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }
  // The newest date found in the data: used the first time this file runs,
  // so an old browser with only sample data never looks "newest".
  function newestRecordTime() {
    let newest = 0;
    const consider = (text) => {
      const time = new Date(text).getTime();
      if (time > newest) newest = time;
    };
    for (const sale of parse(read(DATA_KEYS.sales), [])) { consider(sale.date); consider(sale.refundedAt); }
    for (const key of [DATA_KEYS.expenses, DATA_KEYS.waste, DATA_KEYS.purchaseOrders, HISTORY_KEY]) {
      for (const entry of parse(read(key), [])) consider(entry.date);
    }
    return new Date(newest).toISOString();
  }

  // ---- this browser's notes: its id and when its data last changed -----
  function saveState() {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (error) { /* storage full or blocked */ }
  }
  let state = parse(read(STATE_KEY), null);
  if (!state || typeof state.sourceId !== "string") {
    state = { sourceId: newSourceId(), fingerprint: fingerprint(currentText()), changedAt: newestRecordTime() };
    saveState();
  }

  // ---- sending -------------------------------------------------------
  async function send(dataText, keepalive) {
    sending = true;
    try {
      const data = {};
      for (const [name, key] of Object.entries(DATA_KEYS)) {
        const value = parse(read(key), null);
        if (name === "stock") data[name] = value && typeof value === "object" && !Array.isArray(value) ? value : {};
        else data[name] = Array.isArray(value) ? value : [];
      }
      const body = JSON.stringify({ sourceId: state.sourceId, changedAt: state.changedAt, data: data });
      const response = await fetch(SYNC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body,
        keepalive: Boolean(keepalive) && body.length < 60000,   // lets a last send finish when the tab closes
      });
      if (!response.ok) throw new Error("the backend answered " + response.status);
      lastSentText = dataText;
      retryAt = 0;
    } catch (error) {
      retryAt = Date.now() + RETRY_AFTER_MS;
      if (!warned) {
        warned = true;
        console.warn("POS sync: could not send data to the backend (" + error.message + "). "
          + "The POS keeps working; retrying every " + RETRY_AFTER_MS / 1000 + " seconds.");
      }
    } finally {
      sending = false;
    }
  }

  // ---- the check that runs every 2 seconds ---------------------------
  function check(keepalive) {
    const dataText = currentText();
    const print = fingerprint(dataText);
    if (print !== state.fingerprint) {              // the POS data changed in this browser
      state.fingerprint = print;
      state.changedAt = new Date().toISOString();
      saveState();
    }
    if (dataText !== lastSentText && !sending && Date.now() >= retryAt) send(dataText, keepalive);
  }

  setInterval(check, CHECK_EVERY_MS);
  // Also check right away when the tab is hidden or closed
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") check(true);
  });
  check();
})();
