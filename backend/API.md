# Backend API

Local base URL: http://127.0.0.1:3001

Success responses use { "data": ... }. Errors use { "error": { "code": "...", "message": "...", "details": [] } }. Money is whole IDR rupiah stored as an integer. Timestamps are ISO 8601 UTC.

## Authentication

The first owner is normally created in the terminal with `npm.cmd run create-owner` (one time, while there are no accounts; the password is typed hidden and stored only as a bcrypt hash).

POST /api/auth/bootstrap
Creates the first owner only while the users table is empty. Body: bootstrapToken, name, email, password (minimum 12 characters). Returns an owner and an eight-hour bearer token. The token must match ADMIN_BOOTSTRAP_TOKEN from backend/.env.

POST /api/auth/login
Body: email and password. Returns a user and bearer token. Login is rate-limited.

POST /api/users
Owner only. Creates a manager or cashier. Body: name, email, password (minimum 12 characters), role (manager or cashier).

Send Authorization: Bearer TOKEN to protected routes.

## Health

GET /api/health
Public SQLite connectivity check. Healthy response includes status=ok and database=connected.

## Products

GET /api/products
Any authenticated role. Lists active products and current stock.

POST /api/products
Owner or manager. Body: name, category, price (non-negative integer IDR). New products start with zero stock.

PATCH /api/products/:id
Owner or manager. Updates one or more of name, category, and price.

GET `/api/products/:id/recipe`
Any authenticated user. Returns ingredient IDs, names, units, recipe quantity
per menu item, and current integer cost per unit.

POST `/api/products/:id/recipe`
Owner or manager. Body: `{ ingredientId, quantity }`. Adds or updates the
ingredient amount used for one finished product. The ingredient must be an
active raw inventory item.

DELETE `/api/products/:id/recipe/:ingredientId`
Owner or manager. Removes that ingredient from the product recipe.

## Inventory and movements

GET /api/inventory
Any authenticated role. Lists active product quantities.

POST /api/inventory/:productId/movements
Owner or manager. Body: type (restock or manual_adjustment), quantityChange (nonzero integer), reason. Restocks must be positive. Adjustments may be positive or negative but cannot take stock below zero.

GET /api/stock-movements?productId=1&limit=100
Any authenticated role. Lists newest movements first. Limit is 1 to 500.

### General inventory ledger (migration 002)

All endpoints below require `Authorization: Bearer <token>`. Writes require
owner or manager. Responses use `{ "data": ... }`; errors use
`{ "error": { "code", "message", "details?" } }`.

GET `/api/inventory/items?itemType=raw_ingredient`
Lists active raw ingredients or finished products. Each item has `id`,
`productId` (null for ingredients), `itemType`, `name`, `category`, `unit`,
`quantity`, `minimumQuantity`, `costPerUnit`, `salePrice`, and timestamps.

POST `/api/inventory/items`
Create item. Body: `{ itemType, name, category, unit, quantity,
minimumQuantity, costPerUnit }`. `itemType` is `raw_ingredient` or
`finished_product`. A finished product must also provide integer `salePrice`
in IDR; its POS product and stock row are created in the same transaction.
Non-zero starting quantity creates an attributed `opening` movement.

PATCH `/api/inventory/items/:id`
Edit `name`, `category`, `unit`, `minimumQuantity`, `costPerUnit`; linked
finished products also accept `salePrice`. Fields are optional, but at least
one must be supplied.

POST `/api/inventory/items/:id/movements`
Body: `{ movementType, quantityChange, reason, unitCost? }`. Types include
`stock_in`, `stock_out`, `waste`, and `adjustment`. Stock In values must be
positive; Stock Out and waste values must be negative. A movement that would
make quantity negative is rejected with HTTP 409 `INSUFFICIENT_STOCK`. The
transaction updates quantity and records item snapshot, timestamp, reason,
unit cost and authenticated responsible user.

POST `/api/inventory/receipts`
Purchase receipt in one transaction. Body: `{ lines: [{ itemId, quantity,
unitCost? }], reason }`; each quantity is positive. It updates all quantities
and creates `purchase` movement rows atomically.

GET `/api/inventory/movements?itemId=1&limit=200`
Newest-first history. Each record includes the item snapshot, signed change,
resulting quantity, reason, cost, timestamp and responsible user's name.

Stock in the legacy product table, its inventory row and the general inventory
item are updated together. Sale checkout also writes a `sale` movement in the
general ledger. Database checks and API transactions prevent negative stock.

### Product recipes (migration 003)

`GET /api/products/:id/recipe` reads the product's ingredient lines. A line
contains `{ ingredientId, ingredientName, unit, quantity, costPerUnit }`.
Owner/manager `POST /api/products/:id/recipe` upserts one line using
`{ ingredientId, quantity }`; `DELETE /api/products/:id/recipe/:ingredientId`
removes it. Quantity is the amount used to make one menu item. Recipe costs
come from each raw inventory item's integer `costPerUnit`.

## Sales and verified financial totals

POST /api/sales
Any authenticated role. Requires `Idempotency-Key` header (8-128 characters).
Body: `{ items: [{ productId, quantity }] }`. The server uses saved prices and
recipe costs. It validates finished-product and aggregated ingredient stock,
then in one immediate SQLite transaction writes the sale and sale-item
snapshots, reduces finished and raw stock, records each movement, and snapshots
integer IDR COGS. A retry with the same key and same cart returns the original
sale with HTTP 200 and `meta.replayed: true`; reusing a key for a different cart
returns HTTP 409 `IDEMPOTENCY_KEY_REUSED`. A failed transaction writes nothing.

Each sale item includes `unitCogs`, `cogsTotal`, `cogsKnown`, and
`recipeSnapshot`. Recipe COGS is the sum of ingredient quantity per menu item
times the saved cost per ingredient unit, rounded to whole IDR; a product
without a recipe uses its finished-product cost. Missing costs count as zero
and set `cogsKnown` false.

GET /api/sales?limit=100
GET /api/sales/:id
Any authenticated role. Lists recent sales or returns one sale with its items.

GET `/api/reports/financials?start=2026-10-01T00:00:00.000Z&end=2026-11-01T00:00:00.000Z`
Any authenticated role. Optional ISO 8601 start-inclusive/end-exclusive range.
Returns totalSales, refunded, netSales, orders, averageOrderValue, COGS,
missingCostItems, and grossProfit from database sales and saved cost snapshots.
The report sums all sale totals as Total Sales, subtracts refunded totals for
Net Sales, and counts COGS only for completed sales.

POST `/api/sales/:id/refund`
Owner or manager. Empty JSON body. In one transaction marks a completed sale
refunded, restores each item quantity and records user-attributed `refund`
movements. A second refund attempt returns HTTP 409 `ALREADY_REFUNDED`.

## AI analyst tasks (migration 004)

All AI routes require owner or manager authentication. Current agent tool
permissions are read-only; no agent endpoint can change stock, prices, sales,
or expenses. Reports include deterministic facts from SQLite separately from
qualitative commentary. Monetary and inventory values are never accepted from
model output. The API key is never returned by an endpoint.

`GET /api/ai/agents` lists each role, read-only tools, configured provider and
model, adapter status, timeout, and output-token limit.

`POST /api/ai/agents/inventory_manager/run` with `{}` produces stock balances,
low/out-of-stock items, movement history, and deterministic restock quantities.

`POST /api/ai/agents/finance_analyst/run` accepts `{ "period": "today" }`,
`{ "period": "week" }`, or a custom start/end range. Finance totals use
verified sales and sale-item COGS snapshots. Net profit stays null unless
database expense rows are available.

`POST /api/ai/agents/sales_analyst/run` accepts `{ "period": "7d" }` or
`{ "period": "30d" }` and returns database-derived bestsellers and daily
trends.

`POST /api/ai/agents/operations_manager/run` accepts optional `financePeriod`
(`today` or `week`) and `salesPeriod` (`7d` or `30d`). It creates a parent task,
runs the three specialist tasks, and combines their stored reports and
deterministic risk flags.

`GET /api/ai/tasks?limit=30` lists recent tasks. `GET /api/ai/tasks/:id`
returns the request, status, structured report, token usage, and execution log.
Tasks store failed runs as well as successful reports. Sensitive actions are
not exposed; report approval status is `read_only` and nothing is auto-applied.

Configuration is in `backend/.env`: `AI_PROVIDER`, `AI_MODEL`,
`OPENAI_API_KEY`, `AI_TIMEOUT_MS`, `AI_MAX_OUTPUT_TOKENS`, and
`AI_MAX_INPUT_CHARS`. The provider interface and structured commentary
validation are in place, but the external OpenAI adapter is currently disabled
pending explicit approval to send business report data to that service. Without
an adapter, AI runs fail visibly while POS checkout continues normally.

## Telegram operational reports (migration 005)

The backend starts an official Telegram Bot API long-polling service when both
`TELEGRAM_BOT_TOKEN` and at least one `TELEGRAM_ALLOWED_CHAT_IDS` value are set.
Set chat IDs as comma-separated numeric Telegram chat IDs. `REPORT_TIMEZONE`
controls the current calendar-day window and defaults to `Asia/Jakarta`. The
token stays server-side and is not included in logs or API responses.

Commands: `/start`, `/stock`, `/sales`, `/income`, `/report`, and `/lowstock`.
Since migration 007 they report the POS page's own data (see POS sync below),
with the Dashboard's formulas, refund rule and periods. An optional argument
picks the period: `today`, `week`, `month` (default, like the Dashboard), one
date `YYYY-MM-DD`, or two dates for an inclusive range. Days are cut at
00:00 in `REPORT_TIMEZONE`. Messages are split to fit Telegram's text
limit. Requests and delivery outcomes are saved in `telegram_report_requests`;
unauthorized chats receive only a generic denial. No automatic schedule is
configured.

## POS sync (migration 007)

POST `/api/pos-sync`
Sent by the frontend `pos-sync.js`, no sign-in. Body:
`{ sourceId, changedAt, data: { products, stock, sales, ingredients, expenses,
waste, purchaseOrders } }` with the lists exactly as the POS keeps them in
localStorage; at most 5 MB. Requires `Content-Type: application/json`.
Only the POS page may call it: Origin `null` (index.html opened from disk),
`http://127.0.0.1:PORT` or `http://localhost:PORT`; other origins get 403.
The latest copy per browser is kept in `pos_sync_sources`. The Telegram chat
commands read the copy with the newest `changedAt`. Formulas live in
`pos-sync/dashboard.js` and must stay identical to the frontend `app.js`.

## Telegram automated reporting (migration 006)

`REPORT_SCHEDULER_ENABLED` defaults to `false`. Keep it off until live delivery
checks pass. Once enabled, every newly completed checkout creates one day-to-date
report; idempotent checkout replays do not. A durable weekly report is due each
Monday at 09:00 in `REPORT_TIMEZONE` and covers the previous Monday through
Sunday. The scheduler checks for a missed weekly run after restart and uses a
unique period key to prevent duplicate reports. No daily clock-time report is
configured; the daily report is triggered by each successful payment.

Stock movements, recipe consumption, checkout, refunds, and receipts are
checked for a transition into low stock. One alert is created per item incident
and the incident resets after quantity rises above its saved minimum. Temporary
Telegram API rejections retry with persisted backoff. An interrupted or
ambiguous delivery is marked `uncertain` rather than resent, avoiding duplicate
reports.

Owner or manager manual report endpoints:

- `POST /api/telegram/reports/test-message` with `{}` sends a test message.
- `POST /api/telegram/reports/manual` with `{ "reportType": "daily" }`,
  `weekly`, or `low_stock` sends a report immediately.
- `GET /api/telegram/reports/runs?limit=30` lists delivery state and retries.

These scheduled and manual reports still read the backend checkout tables, not
the POS sync data. All numeric facts come from the POS database. If AI is unavailable, reports
still contain verified figures and deterministic threshold-based suggestions,
with an explicit AI-unavailable note. Expense data is absent, so net profit is
not included.

## Roles

- owner: all listed operations and user creation
- manager: view data, manage products, adjust inventory
- cashier: view data and create sales

## Main errors

400 VALIDATION_ERROR, INVALID_JSON, IDEMPOTENCY_KEY_REQUIRED
401 AUTHENTICATION_REQUIRED, INVALID_TOKEN, INVALID_CREDENTIALS, INVALID_BOOTSTRAP_TOKEN
403 FORBIDDEN
404 NOT_FOUND, PRODUCT_NOT_FOUND, INGREDIENT_NOT_FOUND, SALE_NOT_FOUND, AI_TASK_NOT_FOUND, AI_AGENT_NOT_FOUND
409 CONFLICT, BOOTSTRAP_COMPLETE, INSUFFICIENT_STOCK, INSUFFICIENT_INGREDIENT_STOCK,
INVENTORY_ITEM_MISSING, IDEMPOTENCY_KEY_REUSED, ALREADY_REFUNDED
429 RATE_LIMITED
500 INTERNAL_ERROR
503 DATABASE_UNAVAILABLE, TELEGRAM_NOT_CONFIGURED
504 AI_TIMEOUT
