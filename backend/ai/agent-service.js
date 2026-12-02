const { z } = require("zod");

const AGENTS = {
  inventory_manager: {
    name: "inventory_manager",
    title: "Inventory Manager AI",
    role: "Analyze verified stock balances, low and empty stock, deterministic restock quantities, and recent stock movements. Do not change inventory.",
    tools: ["readInventoryItems", "readInventoryMovementHistory"],
  },
  finance_analyst: {
    name: "finance_analyst",
    title: "Finance Analyst AI",
    role: "Explain verified sales, refunds, saved COGS, and gross profit. Report net profit only if expense rows are present in the database. Do not calculate or invent figures.",
    tools: ["readVerifiedSalesAndCogs", "readExpensesIfAvailable"],
  },
  sales_analyst: {
    name: "sales_analyst",
    title: "Sales Analyst AI",
    role: "Explain verified completed sales, best-selling products, and database-derived sales trends. Do not invent numbers or alter transactions.",
    tools: ["readSalesItems", "readSalesTrends"],
  },
  operations_manager: {
    name: "operations_manager",
    title: "Operations Manager AI",
    role: "Coordinate the specialist findings, explain operational risks, and prepare a concise management report. Do not alter records or invent figures.",
    tools: ["runInventoryManager", "runFinanceAnalyst", "runSalesAnalyst", "readSpecialistReports"],
  },
};

const periodSchema = z.object({
  period: z.enum(["today", "week", "7d", "30d", "custom"]).default("today"),
  start: z.string().datetime({ offset: true }).optional(),
  end: z.string().datetime({ offset: true }).optional(),
}).strict().refine((data) => data.period !== "custom" || (data.start && data.end && data.start < data.end),
  { message: "Custom period requires start and end timestamps, with start before end." });
const operationsRequestSchema = z.object({
  financePeriod: z.enum(["today", "week"]).default("week"),
  salesPeriod: z.enum(["7d", "30d"]).default("7d"),
}).strict();
const commentarySchema = z.object({
  summary: z.string().trim().min(1).max(800),
  observations: z.array(z.string().trim().min(1).max(300)).max(6),
}).strict().superRefine((value, context) => {
  for (const [path, text] of [["summary", value.summary], ...value.observations.map((text, index) => [`observations.${index}`, text])]) {
    if (/\d|\b(?:rp|idr)\b/i.test(text)) context.addIssue({ code: "custom", path: path.split("."), message: "Commentary must not contain numerical claims." });
  }
});

function utcBounds(period, now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period.period === "custom") return { start: new Date(period.start).toISOString(), end: new Date(period.end).toISOString() };
  if (period.period === "today") return { start: day.toISOString(), end: new Date(day.getTime() + 86400000).toISOString() };
  if (period.period === "week") {
    const daysSinceMonday = (day.getUTCDay() + 6) % 7;
    const start = new Date(day.getTime() - daysSinceMonday * 86400000);
    return { start: start.toISOString(), end: new Date(start.getTime() + 7 * 86400000).toISOString() };
  }
  const days = period.period === "7d" ? 7 : 30;
  return { start: new Date(day.getTime() - (days - 1) * 86400000).toISOString(), end: new Date(day.getTime() + 86400000).toISOString() };
}

function log(db, taskId, level, event, details = {}) {
  db.prepare("INSERT INTO ai_agent_logs (task_id,level,event,details_json,created_at) VALUES (?,?,?,?,?)")
    .run(taskId, level, event, JSON.stringify(details), new Date().toISOString());
}

function createTask(db, agentName, userId, request, parentTaskId = null, providerName = "unconfigured", model = "unconfigured") {
  const now = new Date().toISOString();
  const result = db.prepare("INSERT INTO ai_agent_tasks (parent_task_id,agent_name,requested_by,status,provider,model,request_json,created_at,started_at) VALUES (?,?,?,'running',?,?,?,?,?)")
    .run(parentTaskId, agentName, userId, providerName, model, JSON.stringify(request), now, now);
  const taskId = Number(result.lastInsertRowid);
  log(db, taskId, "info", "task.started", { agent: agentName });
  return taskId;
}

function finishTask(db, taskId, status, report, usage = {}) {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO ai_agent_reports (task_id,report_json,approval_status,input_tokens,output_tokens,created_at) VALUES (?,?, 'read_only',?,?,?)")
    .run(taskId, JSON.stringify(report), usage.inputTokens ?? null, usage.outputTokens ?? null, now);
  db.prepare("UPDATE ai_agent_tasks SET status = ?, completed_at = ? WHERE id = ?").run(status, now, taskId);
  log(db, taskId, status === "succeeded" ? "info" : "warning", "task.completed", { status });
}

function failTask(db, taskId, error) {
  const now = new Date().toISOString();
  db.prepare("UPDATE ai_agent_tasks SET status = 'failed', completed_at = ? WHERE id = ?").run(now, taskId);
  log(db, taskId, "error", "task.failed", { code: error.code || "AI_AGENT_FAILED", message: error.message || "Agent failed." });
}

function loadInventoryFacts(db) {
  const items = db.prepare("SELECT id,name,item_type AS itemType,category,unit,quantity,minimum_quantity AS minimumQuantity,cost_per_unit AS costPerUnit FROM inventory_items WHERE active = 1 ORDER BY item_type,name").all();
  const movements = db.prepare("SELECT m.id,m.item_id AS itemId,m.item_name AS itemName,m.movement_type AS movementType,m.quantity_change AS quantityChange,m.resulting_quantity AS resultingQuantity,m.reason,m.created_at AS createdAt,u.name AS responsibleUser FROM inventory_item_movements m JOIN users u ON u.id=m.responsible_user_id ORDER BY m.id DESC LIMIT 100").all();
  const lowStockItems = items.filter((item) => item.quantity <= item.minimumQuantity);
  return {
    generatedAt: new Date().toISOString(),
    itemCount: items.length,
    lowStockItems,
    outOfStockItems: items.filter((item) => item.quantity === 0),
    restockRecommendations: lowStockItems.filter((item) => item.quantity < item.minimumQuantity).map((item) => ({
      itemId: item.id,
      itemName: item.name,
      unit: item.unit,
      currentQuantity: item.quantity,
      minimumQuantity: item.minimumQuantity,
      recommendedQuantity: Number((item.minimumQuantity - item.quantity).toFixed(6)),
      basis: "quantity required to reach the saved minimum threshold",
    })),
    recentMovements: movements,
  };
}

function loadFinanceFacts(db, request) {
  const bounds = utcBounds(request);
  const sales = db.prepare("SELECT COALESCE(SUM(total),0) AS totalSales,COALESCE(SUM(CASE WHEN status='refunded' THEN total ELSE 0 END),0) AS refunded,COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS orders,COALESCE((SELECT SUM(si.cogs_total) FROM sale_items si JOIN sales sx ON sx.id=si.sale_id WHERE sx.status='completed' AND sx.created_at>=? AND sx.created_at<?),0) AS cogs,COALESCE((SELECT SUM(CASE WHEN si.cogs_known=0 THEN si.quantity ELSE 0 END) FROM sale_items si JOIN sales sx ON sx.id=si.sale_id WHERE sx.status='completed' AND sx.created_at>=? AND sx.created_at<?),0) AS missingCostItems FROM sales WHERE created_at>=? AND created_at<?")
    .get(bounds.start, bounds.end, bounds.start, bounds.end, bounds.start, bounds.end);
  const netSales = sales.totalSales - sales.refunded;
  const grossProfit = netSales - sales.cogs;
  const expenseTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='expenses'").get();
  let expenseDataAvailable = false;
  let operatingExpenses = null;
  if (expenseTable) {
    const columns = new Set(db.prepare("PRAGMA table_info(expenses)").all().map((column) => column.name));
    if (["date", "category", "amount"].every((column) => columns.has(column))) {
      const count = db.prepare("SELECT COUNT(*) AS count FROM expenses WHERE date >= ? AND date < ?").get(bounds.start.slice(0, 10), bounds.end.slice(0, 10)).count;
      expenseDataAvailable = count > 0;
      if (expenseDataAvailable) {
        operatingExpenses = db.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE date >= ? AND date < ? AND category != 'Purchases'").get(bounds.start.slice(0, 10), bounds.end.slice(0, 10)).total;
      }
    }
  }
  return {
    period: request.period,
    start: bounds.start,
    endExclusive: bounds.end,
    totalSales: sales.totalSales,
    refunded: sales.refunded,
    netSales,
    orders: sales.orders,
    averageOrderValue: sales.orders ? Math.round(netSales / sales.orders) : 0,
    cogs: sales.cogs,
    missingCostItems: sales.missingCostItems,
    grossProfit,
    expenseDataAvailable,
    operatingExpenses,
    netProfit: expenseDataAvailable ? grossProfit - operatingExpenses : null,
    netProfitNote: expenseDataAvailable ? null : "Net profit is unavailable because expense records are not stored in the database for this period.",
  };
}

function loadSalesFacts(db, period) {
  const days = period === "30d" ? 30 : 7;
  const end = new Date();
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) - (days - 1) * 86400000);
  const startIso = start.toISOString();
  const endIso = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1)).toISOString();
  const rows = db.prepare("SELECT si.product_id AS productId,si.product_name AS productName,SUM(si.quantity) AS unitsSold,SUM(si.line_total) AS revenue,COUNT(DISTINCT s.id) AS orderCount FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.status='completed' AND s.created_at>=? AND s.created_at<? GROUP BY si.product_id,si.product_name ORDER BY unitsSold DESC,revenue DESC LIMIT 10").all(startIso, endIso);
  const trend = db.prepare("SELECT substr(created_at,1,10) AS day,COUNT(*) AS orders,COALESCE(SUM(total),0) AS revenue FROM sales WHERE status='completed' AND created_at>=? AND created_at<? GROUP BY substr(created_at,1,10) ORDER BY day").all(startIso, endIso);
  const totals = db.prepare("SELECT COUNT(*) AS orders,COALESCE(SUM(total),0) AS revenue,COALESCE(SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END),0) AS refundedOrders FROM sales WHERE created_at>=? AND created_at<?").get(startIso, endIso);
  return { periodDays: days, start: startIso, endExclusive: endIso, totals, bestsellers: rows, dailyTrend: trend };
}

const SPECIALISTS = new Set(["inventory_manager", "finance_analyst", "sales_analyst"]);

async function runSpecialist({ db, provider, userId, agentName, request = {}, parentTaskId = null, config = {} }) {
  if (!SPECIALISTS.has(agentName)) throw Object.assign(new Error("Unknown specialist agent."), { status: 404, code: "AI_AGENT_NOT_FOUND" });
  const spec = AGENTS[agentName];
  const taskId = createTask(db, agentName, userId, request, parentTaskId, provider?.name || "unconfigured", provider?.model || "unconfigured");
  try {
    if (!provider || typeof provider.summarize !== "function") throw Object.assign(new Error("AI provider adapter is disabled pending approval to transmit database summaries."), { code: "AI_PROVIDER_DISABLED", status: 503 });
    let verifiedData;
    if (agentName === "inventory_manager") verifiedData = loadInventoryFacts(db);
    if (agentName === "finance_analyst") verifiedData = loadFinanceFacts(db, periodSchema.parse(request));
    if (agentName === "sales_analyst") verifiedData = loadSalesFacts(db, z.enum(["7d", "30d"]).default("7d").parse(request.period));
    log(db, taskId, "info", "database.snapshot_loaded", { rowGroups: Object.keys(verifiedData) });
    const inputText = JSON.stringify(verifiedData);
    const maxInputChars = config.AI_MAX_INPUT_CHARS || 20000;
    const maxInputTokens = config.AI_MAX_INPUT_TOKENS || 6000;
    const estimatedInputTokens = Math.ceil(inputText.length / 4);
    if (inputText.length > maxInputChars || estimatedInputTokens > maxInputTokens) throw Object.assign(new Error("Verified report input exceeds the configured AI input token limit."), { code: "AI_INPUT_TOO_LARGE", status: 413 });
    const timeoutMs = config.AI_TIMEOUT_MS || 12000;
    let timer;
    const controller = new AbortController();
    let ai;
    try {
      ai = await Promise.race([
        provider.summarize({ agentName, rolePrompt: spec.role, verifiedData, maxInputTokens, maxOutputTokens: config.AI_MAX_OUTPUT_TOKENS || 600, signal: controller.signal }),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error("AI provider request timed out."), { code: "AI_TIMEOUT", status: 504 })); }, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
    ai = { ...ai, commentary: commentarySchema.parse(ai.commentary) };
    const report = {
      agent: agentName,
      title: spec.title,
      generatedAt: new Date().toISOString(),
      summary: verifiedData,
      commentary: ai.commentary,
      provenance: { numericFacts: "SQLite queries; not generated by the LLM", provider: provider.name, model: provider.model },
      permissions: { mode: "read_only", tools: spec.tools, actionsExecuted: false, approvalStatus: "read_only" },
    };
    finishTask(db, taskId, "succeeded", report, ai.usage);
    return { taskId, status: "succeeded", report };
  } catch (error) {
    failTask(db, taskId, error);
    throw Object.assign(error, { taskId });
  }
}

function buildOperationalRisks(specialists) {
  const risks = [];
  const inventory = specialists.inventory_manager?.report?.summary;
  if (inventory) {
    for (const item of inventory.outOfStockItems) risks.push({ severity: "high", category: "out_of_stock", itemId: item.id, itemName: item.name, unit: item.unit, currentQuantity: item.quantity, message: "Inventory item is out of stock." });
    for (const item of inventory.lowStockItems.filter((candidate) => candidate.quantity > 0)) risks.push({ severity: "medium", category: "low_stock", itemId: item.id, itemName: item.name, unit: item.unit, currentQuantity: item.quantity, minimumQuantity: item.minimumQuantity, message: "Inventory item is at or below its saved threshold." });
  }
  const finance = specialists.finance_analyst?.report?.summary;
  if (finance?.missingCostItems > 0) risks.push({ severity: "medium", category: "missing_cost", itemCount: finance.missingCostItems, message: "Some completed sale items have unknown saved costs." });
  if (finance && !finance.expenseDataAvailable) risks.push({ severity: "medium", category: "expense_data_unavailable", message: "Net profit cannot be reported until expense data is stored in the database." });
  for (const [agent, outcome] of Object.entries(specialists)) {
    if (outcome.status !== "succeeded") risks.push({ severity: "high", category: "specialist_unavailable", agent, message: "A specialist report could not be completed." });
  }
  return risks;
}

async function runOperationsManager({ db, provider, userId, request, config = {} }) {
  const spec = AGENTS.operations_manager;
  const normalized = operationsRequestSchema.parse(request || {});
  const parentTaskId = createTask(db, spec.name, userId, normalized, null, provider?.name || "unconfigured", provider?.model || "unconfigured");
  try {
    const runs = await Promise.all([
      runSpecialist({ db, provider, userId, agentName: "inventory_manager", request: {}, parentTaskId, config }),
      runSpecialist({ db, provider, userId, agentName: "finance_analyst", request: { period: normalized.financePeriod }, parentTaskId, config }),
      runSpecialist({ db, provider, userId, agentName: "sales_analyst", request: { period: normalized.salesPeriod }, parentTaskId, config }),
    ].map((promise) => promise.catch((error) => ({ taskId: error.taskId || null, status: "failed", error: { code: error.code || "AI_AGENT_FAILED", message: error.message } }))));
    const names = ["inventory_manager", "finance_analyst", "sales_analyst"];
    const specialists = Object.fromEntries(names.map((name, index) => [name, runs[index]]));
    const riskHighlights = buildOperationalRisks(specialists);
    if (!provider || typeof provider.summarize !== "function") throw Object.assign(new Error("AI provider adapter is disabled pending approval to transmit database summaries."), { code: "AI_PROVIDER_DISABLED", status: 503 });
    const aiInput = { specialists: Object.fromEntries(Object.entries(specialists).map(([name, run]) => [name, run.report || { status: run.status, error: run.error }])), riskHighlights };
    const inputText = JSON.stringify(aiInput);
    const maxInputTokens = config.AI_MAX_INPUT_TOKENS || 6000;
    if (inputText.length > (config.AI_MAX_INPUT_CHARS || 20000) || Math.ceil(inputText.length / 4) > maxInputTokens) throw Object.assign(new Error("Consolidated report exceeds the configured AI input token limit."), { code: "AI_INPUT_TOO_LARGE", status: 413 });
    const timeoutMs = config.AI_TIMEOUT_MS || 12000;
    let timer;
    const controller = new AbortController();
    let ai;
    try {
      ai = await Promise.race([
        provider.summarize({ agentName: spec.name, rolePrompt: spec.role, verifiedData: aiInput, maxInputTokens, maxOutputTokens: config.AI_MAX_OUTPUT_TOKENS || 600, signal: controller.signal }),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error("AI provider request timed out."), { code: "AI_TIMEOUT", status: 504 })); }, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
    ai = { ...ai, commentary: commentarySchema.parse(ai.commentary) };
    const partial = Object.values(specialists).some((result) => result.status !== "succeeded");
    const report = {
      agent: spec.name,
      title: spec.title,
      generatedAt: new Date().toISOString(),
      specialists,
      riskHighlights,
      commentary: ai.commentary,
      provenance: { numericFacts: "SQLite specialist reports; not generated by the LLM", provider: provider.name, model: provider.model },
      permissions: { mode: "read_only", tools: spec.tools, actionsExecuted: false, approvalStatus: "read_only" },
    };
    finishTask(db, parentTaskId, partial ? "succeeded_with_warnings" : "succeeded", report, ai.usage);
    return { taskId: parentTaskId, status: partial ? "succeeded_with_warnings" : "succeeded", report };
  } catch (error) {
    failTask(db, parentTaskId, error);
    throw Object.assign(error, { taskId: parentTaskId });
  }
}

module.exports = {
  AGENTS, periodSchema, operationsRequestSchema, loadInventoryFacts, loadFinanceFacts, loadSalesFacts,
  runSpecialist, runOperationsManager, createTask, log, finishTask, failTask,
};
