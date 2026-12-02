/* POST /api/pos-sync
   The POS page (pos-sync.js) sends a copy of its browser data here, so the
   Telegram bot can report the same numbers as the Dashboard. The data is
   stored as-is; pos-sync/dashboard.js does the maths exactly like app.js. */
const express = require("express");
const { z } = require("zod");

// A full snapshot holds every sale, so it can be larger than the 64 kb the
// other API routes accept.
const MAX_BODY = "5mb";

const record = z.record(z.string(), z.unknown());
const list = (max) => z.array(record).max(max);
const syncSchema = z.object({
  sourceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  changedAt: z.string().datetime({ offset: true }),
  data: z.object({
    products: list(5000),
    stock: record,
    sales: list(200000),
    ingredients: list(5000),
    expenses: list(100000),
    waste: list(100000),
    purchaseOrders: list(100000),
  }).strict(),
}).strict();

function createPosSyncRouter({ db, config }) {
  const port = Number(config && config.PORT) || 3001;
  // "null" is what the browser sends for a page opened from disk (file://).
  const allowedOrigins = new Set(["null", `http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const save = db.prepare(`INSERT INTO pos_sync_sources (source_id, origin, changed_at, received_at, snapshot_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET origin = excluded.origin, changed_at = excluded.changed_at,
      received_at = excluded.received_at, snapshot_json = excluded.snapshot_json`);
  const router = express.Router();

  // CORS: only the POS page itself (from disk or from this server) may send.
  // Other websites are refused here, and their browsers block them too.
  router.use((req, res, next) => {
    const origin = req.get("origin");
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return res.status(403).json({ error: { code: "ORIGIN_NOT_ALLOWED", message: "Only the POS page may send POS data." } });
    }
    if (origin !== undefined) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.set("Access-Control-Allow-Methods", "POST");
      res.set("Access-Control-Allow-Headers", "Content-Type");
      res.set("Access-Control-Max-Age", "600");
      if (req.get("access-control-request-private-network") === "true") {
        res.set("Access-Control-Allow-Private-Network", "true");
      }
      return res.sendStatus(204);
    }
    next();
  });

  router.post("/", (req, res, next) => {
    if (!req.is("application/json")) {
      return res.status(415).json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send POS data as application/json." } });
    }
    next();
  }, express.json({ limit: MAX_BODY }), (req, res, next) => {
    try {
      const parsed = syncSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: {
          code: "VALIDATION_ERROR", message: "POS data has an unexpected shape.",
          details: parsed.error.issues.slice(0, 10).map((issue) => ({ field: issue.path.join("."), message: issue.message })),
        } });
      }
      const input = parsed.data;
      const changedAt = new Date(input.changedAt).toISOString();   // stored as UTC so newest-first sorting works
      const receivedAt = new Date().toISOString();
      save.run(input.sourceId, req.get("origin") || "unknown", changedAt, receivedAt, JSON.stringify(input.data));
      res.json({ data: { received: true, sourceId: input.sourceId, changedAt, receivedAt } });
    } catch (error) { next(error); }
  });

  return router;
}

module.exports = { createPosSyncRouter };
