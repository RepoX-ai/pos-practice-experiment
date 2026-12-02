const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { AGENTS, periodSchema, operationsRequestSchema, runSpecialist, runOperationsManager } = require("./agent-service");

function createAiRouter({ db, config, authenticate, allowRoles, provider = null }) {
  const router = express.Router();
  router.use(authenticate, allowRoles("owner", "manager"));
  const runLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false });

  router.get("/agents", (req, res) => {
    res.json({ data: Object.values(AGENTS).map((agent) => ({
      name: agent.name,
      title: agent.title,
      role: agent.role,
      tools: agent.tools,
      permissions: { mode: "read_only", actionsEnabled: false, sensitiveActionsRequireHumanApproval: true },
      status: provider ? "ready" : "provider_disabled",
    })), meta: {
      provider: config.AI_PROVIDER, model: config.AI_MODEL,
      providerAdapterEnabled: Boolean(provider),
      timeoutMs: config.AI_TIMEOUT_MS, maxOutputTokens: config.AI_MAX_OUTPUT_TOKENS,
      maxInputTokens: config.AI_MAX_INPUT_TOKENS,
    } });
  });

  router.get("/dashboard", (req, res, next) => {
    try {
      const taskRows = db.prepare(`SELECT t.id,t.parent_task_id AS parentTaskId,t.agent_name AS agentName,
        t.status,t.provider,t.model,t.created_at AS createdAt,t.started_at AS startedAt,
        t.completed_at AS completedAt,r.approval_status AS approvalStatus
        FROM ai_agent_tasks t LEFT JOIN ai_agent_reports r ON r.task_id=t.id
        ORDER BY t.id DESC LIMIT 30`).all();
      const reportRows = db.prepare(`SELECT t.id AS taskId,t.agent_name AS agentName,t.status,
        r.approval_status AS approvalStatus,r.report_json AS reportJson,r.created_at AS createdAt
        FROM ai_agent_reports r JOIN ai_agent_tasks t ON t.id=r.task_id
        ORDER BY r.id DESC LIMIT 12`).all();
      const logRows = db.prepare(`SELECT l.id,l.task_id AS taskId,t.agent_name AS agentName,
        l.level,l.event,l.details_json AS detailsJson,l.created_at AS createdAt
        FROM ai_agent_logs l JOIN ai_agent_tasks t ON t.id=l.task_id
        ORDER BY l.id DESC LIMIT 40`).all();
      const currentStock = db.prepare(`SELECT id AS itemId,name AS itemName,quantity,unit,
        minimum_quantity AS minimumQuantity FROM inventory_items
        WHERE active=1 AND quantity<=minimum_quantity ORDER BY quantity,name`).all();
      const pendingApprovals = db.prepare(`SELECT r.id AS reportId,r.task_id AS taskId,
        t.agent_name AS agentName,r.approval_status AS approvalStatus,r.created_at AS createdAt
        FROM ai_agent_reports r JOIN ai_agent_tasks t ON t.id=r.task_id
        WHERE r.approval_status='pending' ORDER BY r.id DESC LIMIT 30`).all();
      const reportRuns = db.prepare(`SELECT id,report_type AS reportType,status,attempts,
        delivered_parts AS deliveredParts,total_parts AS totalParts,last_error_code AS errorCode,
        created_at AS createdAt,completed_at AS completedAt FROM telegram_report_runs
        ORDER BY id DESC LIMIT 20`).all();
      const commandRequests = db.prepare(`SELECT command,status,authorized,
        CASE WHEN authorized=1 THEN 'Authorized chat' ELSE 'Unauthorized chat' END AS chatLabel,
        error_code AS errorCode,created_at AS createdAt FROM telegram_report_requests
        ORDER BY id DESC LIMIT 20`).all();
      const incidents = db.prepare(`SELECT item_name AS itemName,unit,quantity_at_alert AS quantity,
        minimum_at_alert AS minimum,status,opened_at AS openedAt,resolved_at AS resolvedAt
        FROM telegram_low_stock_incidents ORDER BY id DESC LIMIT 20`).all();
      const latest = new Map();
      for (const task of taskRows) if (!latest.has(task.agentName)) latest.set(task.agentName, task);
      const agents = Object.values(AGENTS).map((agent) => {
        const task = latest.get(agent.name) || null;
        return {
          name: agent.name,
          title: agent.title,
          role: agent.role,
          tools: agent.tools,
          permissions: { mode: "read_only", actionsEnabled: false, humanApprovalRequired: true },
          status: task?.status || (provider ? "ready" : "provider_disabled"),
          latestTask: task,
        };
      });
      const recommendations = currentStock.map((item) => ({
        ...item,
        recommendedQuantity: Math.max(0, Number((item.minimumQuantity - item.quantity).toFixed(6))),
        reason: "Current quantity is at or below the saved minimum; review before restocking.",
        status: "pending_review",
      }));
      const reports = reportRows.map((row) => {
        let report = null;
        try { report = JSON.parse(row.reportJson); } catch { /* Keep the dashboard usable for malformed old rows. */ }
        return {
          taskId: row.taskId,
          agentName: row.agentName,
          status: row.status,
          approvalStatus: row.approvalStatus,
          createdAt: row.createdAt,
          summary: report?.commentary?.summary || report?.title || "Structured report saved.",
        };
      });
      const logs = logRows.map((row) => {
        let details = {};
        try { details = JSON.parse(row.detailsJson); } catch { /* Ignore malformed legacy log details. */ }
        return { ...row, detailsJson: undefined, details };
      });
      const telegramNotifications = [
        ...reportRuns.map((row) => ({ kind: "report", ...row })),
        ...commandRequests.map((row) => ({ kind: "command", ...row })),
      ].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30);
      res.json({ data: {
        agents,
        tasks: taskRows,
        reports,
        telegramNotifications,
        pendingRecommendations: recommendations,
        pendingApprovals,
        lowStockIncidents: incidents,
        logs,
        errors: logs.filter((entry) => entry.level === "error"),
        configuration: {
          provider: config.AI_PROVIDER,
          model: config.AI_MODEL,
          providerAdapterEnabled: Boolean(provider),
          telegramConfigured: Boolean(config.TELEGRAM_BOT_TOKEN && (config.telegramAllowedChatIds || []).length),
          schedulerEnabled: Boolean(config.REPORT_SCHEDULER_ENABLED),
          reportTimezone: config.REPORT_TIMEZONE || "Asia/Jakarta",
        },
      } });
    } catch (error) { next(error); }
  });

  router.post("/agents/:agentName/run", runLimiter, async (req, res, next) => {
    try {
      const agentName = req.params.agentName;
      if (agentName === "operations_manager") {
        const request = operationsRequestSchema.parse(req.body || {});
        const result = await runOperationsManager({ db, provider, userId: req.user.id, request, config });
        return res.status(201).json({ data: result });
      }
      const request = agentName === "finance_analyst"
        ? periodSchema.parse(req.body || {})
        : agentName === "sales_analyst"
          ? requireSalesRequest(req.body)
          : agentName === "inventory_manager"
            ? requireEmptyRequest(req.body)
            : null;
      if (!request) {
        const error = new Error("Unknown or not yet enabled independent agent.");
        error.status = 404; error.code = "AI_AGENT_NOT_FOUND"; throw error;
      }
      const result = await runSpecialist({ db, provider, userId: req.user.id, agentName, request, config });
      res.status(201).json({ data: result });
    } catch (error) { next(error); }
  });

  router.get("/tasks", (req, res, next) => {
    try {
      const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
      const rows = db.prepare("SELECT t.id,t.parent_task_id AS parentTaskId,t.agent_name AS agentName,t.status,t.provider,t.model,t.created_at AS createdAt,t.started_at AS startedAt,t.completed_at AS completedAt,r.approval_status AS approvalStatus FROM ai_agent_tasks t LEFT JOIN ai_agent_reports r ON r.task_id=t.id ORDER BY t.id DESC LIMIT ?").all(limit);
      res.json({ data: rows });
    } catch (error) { next(error); }
  });

  router.get("/tasks/:id", (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        const error = new Error("Invalid AI task id."); error.status = 400; error.code = "VALIDATION_ERROR"; throw error;
      }
      const task = db.prepare("SELECT id,parent_task_id AS parentTaskId,agent_name AS agentName,requested_by AS requestedBy,status,provider,model,request_json AS requestJson,created_at AS createdAt,started_at AS startedAt,completed_at AS completedAt FROM ai_agent_tasks WHERE id=?").get(id);
      if (!task) { const error = new Error("AI task was not found."); error.status = 404; error.code = "AI_TASK_NOT_FOUND"; throw error; }
      const report = db.prepare("SELECT report_json AS reportJson,approval_status AS approvalStatus,input_tokens AS inputTokens,output_tokens AS outputTokens,created_at AS createdAt FROM ai_agent_reports WHERE task_id=?").get(id);
      const logs = db.prepare("SELECT id,level,event,details_json AS detailsJson,created_at AS createdAt FROM ai_agent_logs WHERE task_id=? ORDER BY id").all(id);
      res.json({ data: {
        task: { ...task, request: JSON.parse(task.requestJson) },
        report: report ? { ...report, report: JSON.parse(report.reportJson) } : null,
        logs: logs.map((entry) => ({ ...entry, details: JSON.parse(entry.detailsJson) })),
      } });
    } catch (error) { next(error); }
  });
  return router;
}

function requireSalesRequest(input) {
  const { z } = require("zod");
  return z.object({ period: z.enum(["7d", "30d"]).default("7d") }).strict().parse(input || {});
}
function requireEmptyRequest(input) {
  const { z } = require("zod");
  return z.object({}).strict().parse(input || {});
}

module.exports = { createAiRouter };
