const express = require("express");
const { z } = require("zod");

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const error = new Error("Request validation failed.");
  error.status = 400;
  error.code = "VALIDATION_ERROR";
  error.details = result.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
  throw error;
}

function createTelegramReportsRouter({ reports, authenticate, allowRoles }) {
  const router = express.Router();
  router.get("/runs", authenticate, allowRoles("owner", "manager"), (req, res, next) => {
    try {
      const limit = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).strict(), req.query).limit;
      res.json({ data: reports.listRuns(limit) });
    } catch (error) { next(error); }
  });
  router.post("/manual", authenticate, allowRoles("owner", "manager"), async (req, res, next) => {
    try {
      const body = parse(z.object({ reportType: z.enum(["daily", "weekly", "low_stock"]) }).strict(), req.body);
      const result = await reports.manual(body.reportType);
      res.status(result.status === "delivered" ? 200 : 202).json({ data: result });
    } catch (error) { next(error); }
  });
  router.post("/test-message", authenticate, allowRoles("owner"), async (req, res, next) => {
    try {
      parse(z.object({}).strict(), req.body || {});
      const result = await reports.testMessage();
      res.status(result.status === "delivered" ? 200 : 202).json({ data: result });
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = { createTelegramReportsRouter };
