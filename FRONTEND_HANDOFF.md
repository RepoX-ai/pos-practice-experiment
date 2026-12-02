# Frontend handoff: backend API

No frontend files were changed. The frontend remains localStorage-based and does not call the API yet.

## Local API

Base URL: http://127.0.0.1:3001

The browser will need to send JSON requests and attach Authorization: Bearer TOKEN after sign-in. The current file:// page cannot call this API as configured; serve the frontend over HTTP and agree on an allowed origin before browser integration.

## Existing feature mapping

- Product list: GET /api/products
- Cart: keep cart interaction in the UI, then submit product IDs and quantities to POST /api/sales at checkout. The server recalculates prices.
- Checkout: POST /api/sales; use the returned sale on success.
- Inventory: GET /api/inventory
- Stock adjustments: POST /api/inventory/:productId/movements
- Stock history: GET /api/stock-movements
- Sales history: GET /api/sales and GET /api/sales/:id
- Sign-in: POST /api/auth/login; initial owner setup: POST /api/auth/bootstrap

Success responses wrap payloads under data. Errors include error.code and error.message. Full details and role rules are in backend/API.md.

Do not let localStorage and the API compete as sources of truth. Plan a one-time import of existing browser records before switching screens to the database.
