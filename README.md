# POS Practice

A small Point-of-Sale web page for practice, written in plain HTML, CSS and
JavaScript. Everything is saved in the browser's localStorage, so
`index.html` can be opened straight from the file system. If the backend is
running, `pos-sync.js` also sends a copy of that data to it for the Telegram
reports; the POS works the same without it.

## Files

| File         | What it does                                                        |
|--------------|---------------------------------------------------------------------|
| `index.html` | The page structure: one `<section>` per part of the site            |
| `style.css`  | Colours, layout, tables, forms, cards and buttons                   |
| `app.js`     | All the logic: cart, checkout, stock, dashboard and localStorage    |
| `pos-sync.js` | Sends a copy of the POS data to the backend for Telegram reports    |

The `backend/` folder is an optional server. The cashier, stock and dashboard
pages work without it. It receives the copy from `pos-sync.js`, runs the
Telegram bot, and serves the AI Team page.

## How to open it

Double-click `index.html` (or right-click it and choose *Open with* your
browser). No installation and no server are needed.

The links in the top bar switch between pages. Each page also has its own
address, for example `index.html#dashboard` opens the Dashboard. Products,
Cart and Checkout are shown together, because that is the cashier screen.

## The pages

1. **Dashboard** - sales, costs and profit for a period (see the formulas
   below).
2. **Products / Cart / Checkout** - the cashier screen. Click *Add to cart*,
   change quantities, then **Pay**. Paying saves the sale and takes the items
   out of stock. If a product has too little stock, checkout is blocked and
   the message names the product and how many are available.
3. **Sales History** - every sale with its date, items and total. **Refund**
   puts the items back into stock and records the refunded amount. A sale can
   only be refunded once.
4. **Inventory** - add products, change the stock, the low-stock threshold or
   the cost and click **Save**, or add stock with **Add stock**. Rows turn
   orange when stock is at or below the threshold. The **Recipes** editor
   below it lists the ingredients used for one unit of a product; the
   dashboard uses that as the product's cost.
5. **Stock History** - every product stock change, newest first: Sale,
   Refund, Restock or Manual adjustment, with the resulting stock. Filter by
   product.
6. **Purchase Orders** - buy ingredients from a supplier. Add one line at a
   time (unit and cost fill in automatically, the cost can be changed), then
   **Save purchase order**. Saving adds the quantities to the ingredient stock
   and records a "Purchases" expense. **Details** shows the lines of a saved
   order; **Delete** removes the order and its expense entry.
7. **Suppliers** - name, phone and notes. Can be deleted.
8. **Ingredients** - name, unit (g, ml, pcs, ...), default cost per unit and
   current stock. Can be deleted.
9. **Expenses** - rent, salary, utilities and other costs. Purchases appear
   here automatically and cannot be edited on this page.
10. **Waste** - ingredients thrown away. The ingredient stock goes down and the
    cost (QTY x default cost per unit) counts on the dashboard.

Prices are shown in Indonesian Rupiah, for example `Rp 25.000`.

## Dashboard formulas

Pick a period at the top: Today, This Week (Monday to Sunday), This Month,
or a custom range of days. Every card uses only the records inside that
period.

- **Total Sales** = sum of all sale totals in the period, before refunds.
- **Orders** = number of sales in the period that were not refunded.
- **Average Order Value** = Net Sales / Orders (0 when there are no orders).
- **Refunded** = sum of the totals of sales in the period that were refunded.
- **Net Sales** = Total Sales - Refunded.
- **COGS** (cost of goods sold) = ingredient cost of the items in non-refunded
  sales, from each product's recipe at the current ingredient costs. A product
  without a recipe uses its Cost field. Unknown costs count as Rp 0 and are
  noted under the card.
- **Gross Profit** = Net Sales - COGS.
- **Operating Expenses** = sum of expenses in the period, except "Purchases".
- **Waste Cost** = sum of the waste entries in the period.
- **Estimated Profit** = Gross Profit - Operating Expenses - Waste Cost.

Purchase orders in the period are shown under the cards for information.
They are not subtracted again, because ingredient costs are already part
of COGS.

## Where is the data?

In the browser's localStorage, one key per list:

| Key                           | Contents                                   |
|-------------------------------|--------------------------------------------|
| `pos-practice-products`       | products (name, price, category, cost, recipe) |
| `pos-practice-stock`          | product stock and threshold, per product id |
| `pos-practice-stock-history`  | every product stock change                 |
| `pos-practice-cart`           | the current cart                           |
| `pos-practice-sales`          | past sales (with the refund status)        |
| `pos-practice-suppliers`      | suppliers                                  |
| `pos-practice-ingredients`    | ingredients, with their stock              |
| `pos-practice-purchase-orders`| saved purchase orders                      |
| `pos-practice-purchase-draft` | the purchase order being built right now   |
| `pos-practice-expenses`       | expenses, including the "Purchases" ones   |
| `pos-practice-waste`          | waste entries                              |

The six sample products are written to localStorage on the first visit,
with 20 in stock and a threshold of 5. Everything else starts empty: the
tables are empty and the dashboard shows zeros until you add data.

The data survives refreshes and closing the browser, but it belongs to this
browser on this computer: another browser or another computer starts empty.
To reset everything, open DevTools (`F12`), go to Console and run:

```js
localStorage.clear()
```

Then refresh the page. The sample products come back.

## Things to try next

- Add a few ingredients and suppliers, save a purchase order, then give
  Es Teh Manis a recipe, sell two units, and watch COGS change on the
  dashboard.
- Change the colours in the `:root` block at the top of `style.css`.
- Add a "Delete product" button to the Inventory table.

## Telegram chat reports

The bot answers `/sales`, `/report`, `/income`, `/stock` and `/lowstock` with
the same numbers as the Dashboard. The data comes from `pos-sync.js`:

1. Start the backend (`npm.cmd start` in the `backend` folder).
2. Open the POS (double-click `index.html`, or `http://127.0.0.1:3001/`).
   Every 2 seconds it checks for changes and sends a copy within seconds.
   If the backend is off, it tries again every 30 seconds.
3. Ask the bot, for example `/sales today`.

Periods work like the Dashboard: `today`, `week` (Monday to Sunday),
`month` (the default, like the Dashboard), one date (`/sales 2026-11-05`)
or a range with both days included (`/report 2026-11-01 2026-11-07`).
Days run from 00:00 to 24:00 Asia/Jakarta time. Refunded sales count in
Total Sales and Refunded, and nowhere else, exactly as on the Dashboard.

Each browser keeps its own localStorage, so the page opened from disk and the
page at `127.0.0.1:3001` can hold different data. The bot reports the browser
whose POS data changed most recently, and each reply names it at the bottom.

The formulas are copied in `backend/pos-sync/dashboard.js`. If you change a
Dashboard formula in `app.js`, change it there too.

## Telegram automated reports

The backend supports a day-to-date report after each successful payment, a
weekly report due Monday at 09:00, and deduplicated low-stock alerts. Run history
and alert incidents are saved in SQLite. `REPORT_SCHEDULER_ENABLED` defaults to
`false`; test delivery with the owner-only endpoints in `backend/API.md` before
enabling automation. Reports use verified database figures and remain
available when AI summarization is unavailable.
