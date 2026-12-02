/*
 * AI Team Dashboard
 * This page reads live backend state. The access token is kept in memory only;
 * it is never written to localStorage or included in page URLs.
 */
(function () {
  "use strict";

  let accessToken = null;
  let currentUser = null;
  const $ = (id) => document.getElementById(id);
  const dateFormatter = new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta",
  });

  function showMessage(text, isError = false) {
    const node = $(accessToken ? "ai-dashboard-message" : "ai-auth-message");
    node.textContent = text;
    node.classList.toggle("error", isError);
  }

  async function api(path, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (accessToken) headers.Authorization = "Bearer " + accessToken;
    const response = await fetch(path, { ...options, headers });
    let body = {};
    try { body = await response.json(); } catch { /* Report a useful status below. */ }
    if (!response.ok) throw new Error(body.error?.message || `Request failed (${response.status}).`);
    return body.data;
  }

  function dateText(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : dateFormatter.format(date);
  }

  function cell(row, value, className = "") {
    const item = document.createElement("td");
    item.textContent = value == null || value === "" ? "—" : String(value);
    if (className) item.className = className;
    row.appendChild(item);
  }

  function fillTable(bodyId, emptyId, rows, renderRow) {
    const body = $(bodyId);
    body.replaceChildren();
    for (const data of rows) {
      const row = document.createElement("tr");
      renderRow(row, data);
      body.appendChild(row);
    }
    $(emptyId).hidden = rows.length > 0;
    body.closest(".table-wrap").hidden = rows.length === 0;
  }

  function humanize(value) {
    return String(value || "not_run").replaceAll("_", " ");
  }

  function renderAgents(agents, config) {
    const grid = $("ai-agent-grid");
    grid.replaceChildren();
    for (const agent of agents) {
      const card = document.createElement("article");
      card.className = "ai-agent-card";
      const heading = document.createElement("div");
      heading.className = "ai-agent-heading";
      const title = document.createElement("h4");
      title.textContent = agent.title;
      const status = document.createElement("span");
      status.className = "ai-status ai-status-" + String(agent.status).replace(/[^a-z0-9_-]/gi, "-").replaceAll("_", "-");
      status.textContent = humanize(agent.status);
      heading.append(title, status);
      const role = document.createElement("p");
      role.textContent = agent.role;
      const permissions = document.createElement("small");
      permissions.className = "muted";
      permissions.textContent = `Read only · ${agent.tools.join(", ")}`;
      const latest = document.createElement("small");
      latest.className = "muted ai-latest-task";
      latest.textContent = agent.latestTask
        ? `Latest task #${agent.latestTask.id}: ${humanize(agent.latestTask.status)} · ${dateText(agent.latestTask.createdAt)}`
        : "No task has run yet.";
      card.append(heading, role, permissions, latest);
      grid.appendChild(card);
    }
    const providerNote = config.providerAdapterEnabled
      ? `Provider: ${config.provider} · ${config.model}`
      : "AI provider is disabled; runs will be logged as unavailable. No report data is sent to an AI service.";
    const telegramNote = config.telegramConfigured
      ? "Telegram configured"
      : "Telegram credentials and allowed chats are not configured";
    const schedulerNote = config.schedulerEnabled ? "Automatic reports enabled" : "Automatic reports disabled until live delivery tests pass";
    showMessage(`${providerNote} · ${telegramNote} · ${schedulerNote}`);
  }

  function renderDashboard(data) {
    renderAgents(data.agents, data.configuration);
    fillTable("ai-task-list", "ai-task-empty", data.tasks, (row, task) => {
      cell(row, humanize(task.agentName));
      cell(row, humanize(task.status), task.status === "failed" ? "negative" : "");
      cell(row, dateText(task.createdAt));
      cell(row, humanize(task.approvalStatus));
    });
    fillTable("ai-report-list", "ai-report-empty", data.reports, (row, report) => {
      cell(row, humanize(report.agentName));
      cell(row, report.summary);
      cell(row, humanize(report.status));
      cell(row, dateText(report.createdAt));
    });
    fillTable("ai-recommendation-list", "ai-recommendation-empty", data.pendingRecommendations, (row, item) => {
      cell(row, item.itemName);
      cell(row, `${item.quantity} ${item.unit}`);
      cell(row, `${item.minimumQuantity} ${item.unit}`);
      cell(row, `${item.recommendedQuantity} ${item.unit}`);
      cell(row, humanize(item.status));
    });
    fillTable("ai-approval-list", "ai-approval-empty", data.pendingApprovals, (row, item) => {
      cell(row, humanize(item.agentName));
      cell(row, `Task #${item.taskId}`);
      cell(row, humanize(item.approvalStatus));
      cell(row, dateText(item.createdAt));
    });
    fillTable("ai-telegram-list", "ai-telegram-empty", data.telegramNotifications, (row, item) => {
      cell(row, humanize(item.kind));
      cell(row, item.kind === "command" ? `/${item.command} · ${item.chatLabel}` : `${humanize(item.reportType)} report`);
      cell(row, humanize(item.status), ["failed", "uncertain", "unauthorized"].includes(item.status) ? "negative" : "");
      cell(row, dateText(item.createdAt));
    });
    fillTable("ai-log-list", "ai-log-empty", data.logs, (row, entry) => {
      cell(row, humanize(entry.agentName));
      cell(row, humanize(entry.level), entry.level === "error" ? "negative" : "");
      cell(row, entry.event);
      const details = entry.details || {};
      cell(row, details.message || details.code || JSON.stringify(details));
      cell(row, dateText(entry.createdAt));
    });
    if (data.errors.length) showMessage(`Dashboard refreshed. ${data.errors.length} recent agent error(s) need review.`, true);
  }

  async function refreshDashboard() {
    if (!accessToken) return;
    $("ai-refresh-button").disabled = true;
    try {
      const data = await api("/api/ai/dashboard");
      renderDashboard(data);
    } catch (error) {
      if (/token|authentication|unauthorized/i.test(error.message)) signOut();
      showMessage(error.message, true);
    } finally { $("ai-refresh-button").disabled = false; }
  }

  function signOut() {
    accessToken = null;
    currentUser = null;
    $("ai-login-password").value = "";
    $("ai-dashboard-panel").hidden = true;
    $("ai-auth-panel").hidden = false;
    showMessage("Sign in with an owner or manager account to view live backend activity.");
  }

  async function runAgent() {
    const button = $("ai-run-agent-button");
    button.disabled = true;
    const agent = $("ai-agent-select").value;
    showMessage(`Running ${humanize(agent)}…`);
    try {
      const result = await api(`/api/ai/agents/${encodeURIComponent(agent)}/run`, {
        method: "POST", body: JSON.stringify({}),
      });
      showMessage(`${humanize(agent)} completed task #${result.taskId}.`);
    } catch (error) {
      showMessage(`${humanize(agent)} did not complete: ${error.message}`, true);
    } finally {
      button.disabled = false;
      await refreshDashboard();
    }
  }

  async function requestReport() {
    const button = $("ai-request-report-button");
    button.disabled = true;
    const reportType = $("ai-report-select").value;
    showMessage(`Requesting ${humanize(reportType)} Telegram report…`);
    try {
      const result = await api("/api/telegram/reports/manual", {
        method: "POST", body: JSON.stringify({ reportType }),
      });
      showMessage(`${humanize(reportType)} report ${humanize(result.status)} (run #${result.id}).`);
    } catch (error) {
      showMessage(`Report was not sent: ${error.message}`, true);
    } finally {
      button.disabled = false;
      await refreshDashboard();
    }
  }

  $("ai-login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    showMessage("Signing in…");
    try {
      const result = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: $("ai-login-email").value.trim(), password: $("ai-login-password").value }),
      });
      accessToken = result.token;
      currentUser = result.user;
      $("ai-auth-panel").hidden = true;
      $("ai-dashboard-panel").hidden = false;
      $("ai-user-label").textContent = `${currentUser.name} · ${currentUser.role}`;
      $("ai-login-password").value = "";
      await refreshDashboard();
    } catch (error) {
      showMessage(error.message, true);
    } finally { submit.disabled = false; }
  });

  $("ai-refresh-button").addEventListener("click", refreshDashboard);
  $("ai-logout-button").addEventListener("click", signOut);
  $("ai-run-agent-button").addEventListener("click", runAgent);
  $("ai-request-report-button").addEventListener("click", requestReport);
  window.addEventListener("hashchange", () => {
    if (location.hash === "#ai-team" && accessToken) refreshDashboard();
  });
})();
