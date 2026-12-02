CREATE TABLE ai_agent_tasks (
  id INTEGER PRIMARY KEY,
  parent_task_id INTEGER REFERENCES ai_agent_tasks(id) ON DELETE CASCADE,
  agent_name TEXT NOT NULL CHECK (agent_name IN ('inventory_manager', 'finance_analyst', 'sales_analyst', 'operations_manager')),
  requested_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'succeeded_with_warnings', 'failed')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  request_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);
CREATE TABLE ai_agent_logs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES ai_agent_tasks(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
  event TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE ai_agent_reports (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL UNIQUE REFERENCES ai_agent_tasks(id) ON DELETE CASCADE,
  report_json TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'read_only' CHECK (approval_status IN ('read_only', 'pending', 'approved', 'rejected')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ai_tasks_created ON ai_agent_tasks(created_at DESC);
CREATE INDEX idx_ai_tasks_parent ON ai_agent_tasks(parent_task_id);
CREATE INDEX idx_ai_logs_task ON ai_agent_logs(task_id, id);
