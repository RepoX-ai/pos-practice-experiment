/* =====================================================================
   POS Practice - app.js
   ---------------------------------------------------------------------
   All the logic for the page lives in this file. It is long, so here is
   a table of contents. Search for the number to jump to a part.

      1. Sample data and settings
      2. localStorage helpers (keys, load, save)
      3. State: all the data lists
      4. Small utilities (money, dates, text, reading inputs, messages)
      5. Product stock changes
      6. Cart
      7. Checkout and refunds
      8. Inventory: products and recipes
      9. Suppliers and ingredients
     10. Purchase orders
     11. Expenses
     12. Waste
     13. Dashboard calculations
     14. Rendering (turning data into HTML)
     15. Pages (showing one part of the site at a time)
     16. Event listeners
     17. Start

   The data lives in localStorage (one key per list) and survives a page
   refresh, but only in THIS browser. Every change follows the same
   pattern: change the list -> saveAll() -> renderAll().
   ===================================================================== */

/* ---------------------------------------------------------------------
   1. SAMPLE DATA AND SETTINGS
   The sample products are used only the first time the page opens (or
   after localStorage is cleared). After that the products live in
   localStorage, and new ones are added through the Inventory form.
   --------------------------------------------------------------------- */
const SAMPLE_PRODUCTS = [
  { id: 1, name: "Kopi Hitam",    price: 15000, category: "Drinks" },
  { id: 2, name: "Es Teh Manis",  price: 8000,  category: "Drinks" },
  { id: 3, name: "Cappuccino",    price: 25000, category: "Drinks" },
  { id: 4, name: "Roti Bakar",    price: 18000, category: "Food"   },
  { id: 5, name: "Nasi Goreng",   price: 30000, category: "Food"   },
  { id: 6, name: "Pisang Goreng", price: 12000, category: "Snacks" },
];

const SAMPLE_STOCK_QTY = 20;   // starting stock for a product that has no stock record yet
const SAMPLE_THRESHOLD = 5;    // warn when stock is at or below this number
const DEFAULT_PAGE     = "products";   // the section shown when the address has no #hash

/* ---------------------------------------------------------------------
   2. localStorage HELPERS
   localStorage can only store text, so we turn our data into JSON text
   when saving, and back into arrays/objects when loading.
   Each list has its own key (its own "drawer" in localStorage).
   --------------------------------------------------------------------- */
const KEYS = {
  products:       "pos-practice-products",
  stock:          "pos-practice-stock",
  stockHistory:   "pos-practice-stock-history",
  cart:           "pos-practice-cart",
  sales:          "pos-practice-sales",
  suppliers:      "pos-practice-suppliers",
  ingredients:    "pos-practice-ingredients",
  purchaseOrders: "pos-practice-purchase-orders",
  purchaseDraft:  "pos-practice-purchase-draft",
  expenses:       "pos-practice-expenses",
  waste:          "pos-practice-waste",
};

// fallback = what to return when nothing is saved yet (an [] or a {})
function loadFromStorage(key, fallback) {
  try {
    const text = localStorage.getItem(key);   // null if nothing saved yet
    return text ? JSON.parse(text) : fallback;
  } catch (error) {
    return fallback;                          // saved text was broken -> start fresh
  }
}

function saveToStorage(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

/* ---------------------------------------------------------------------
   3. STATE (the data that changes while the app runs)

   products       = [{ id, name, price, category, cost, recipe }]
                      cost   = ingredient cost of one unit (optional)
                      recipe = [{ ingredientId, qty }] (optional)
   stock          = { "1": { qty, threshold }, ... }  keyed by product id
   stockHistory   = [{ date, productId, productName, type, change, resulting }]
   cart           = [{ productId, qty }]
   sales          = [{ id, date, items: [{ productId, name, price, qty }], total,
                       refunded, refundedAt, refundAmount }]
   suppliers      = [{ id, name, phone, notes }]
   ingredients    = [{ id, name, unit, cost, stock }]
   purchaseOrders = [{ id, date, supplierId, supplierName, lines, grandTotal }]
                      lines = [{ ingredientId, ingredientName, unit, qty, cost, total }]
   purchaseDraft  = the lines of the order being built right now
   expenses       = [{ id, date, category, description, amount, supplier, purchaseOrderId }]
   waste          = [{ id, date, ingredientId, ingredientName, unit, qty, reason, cost }]
   --------------------------------------------------------------------- */
let products       = loadFromStorage(KEYS.products, []);
let stock          = loadFromStorage(KEYS.stock, {});
let stockHistory   = loadFromStorage(KEYS.stockHistory, []);
let cart           = loadFromStorage(KEYS.cart, []);
let sales          = loadFromStorage(KEYS.sales, []);
let suppliers      = loadFromStorage(KEYS.suppliers, []);
let ingredients    = loadFromStorage(KEYS.ingredients, []);
let purchaseOrders = loadFromStorage(KEYS.purchaseOrders, []);
let purchaseDraft  = loadFromStorage(KEYS.purchaseDraft, []);
let expenses       = loadFromStorage(KEYS.expenses, []);
let waste          = loadFromStorage(KEYS.waste, []);

// Not saved: which purchase order is expanded in the table (null = none)
let expandedOrderId = null;

// First visit: start with the sample products (slice() makes a copy)
if (products.length === 0) {
  products = SAMPLE_PRODUCTS.slice();
}

// Safety: drop cart lines whose product no longer exists.
// (findProduct is defined a bit further down; that is fine in JavaScript.)
cart = cart.filter((line) => findProduct(line.productId) !== undefined);

// Safety: make sure every product has a stock record (see getStock below)
for (const product of products) {
  getStock(product.id);
}

// Sales saved by the first version of this page have no id. Give them one,
// so the Refund button can find them.
let nextSaleId = nextId(sales);
for (const sale of sales) {
  if (!sale.id) {
    sale.id = nextSaleId;
    nextSaleId += 1;
  }
}

/* ---------------------------------------------------------------------
   4. SMALL UTILITIES
   --------------------------------------------------------------------- */

// Shorter way to write document.getElementById("...")
function byId(id) {
  return document.getElementById(id);
}

// Turn 25000 into the text "Rp 25.000".
// "id-ID" tells the browser to use Indonesian formatting, which uses
// dots as thousand separators.
function formatRupiah(amount) {
  return "Rp " + amount.toLocaleString("id-ID", { maximumFractionDigits: 2 });
}

// Two-digit number: 7 -> "07"
function pad(number) {
  return String(number).padStart(2, "0");
}

// Today as "2026-10-27", the format that <input type="date"> uses
function todayText() {
  const now = new Date();
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

// Dates are stored in two ways:
//   "2026-10-27"               from a date box (a day, no time)
//   "2026-10-27T08:30:00.000Z" from new Date().toISOString() (exact moment)
// This turns either text into a Date object.
function toDate(text) {
  if (!text) return new Date(0);
  if (text.length === 10) {
    const parts = text.split("-");
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));   // local midnight
  }
  return new Date(text);
}

// "2026-10-27" -> "27 Okt 2026",  full ISO text -> "27 Okt 2026, 15.30"
function formatDate(text) {
  if (text && text.length === 10) {
    return toDate(text).toLocaleDateString("id-ID", { dateStyle: "medium" });
  }
  return toDate(text).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
}

// A Date object -> "27 Okt 2026"
function formatDay(date) {
  return date.toLocaleDateString("id-ID", { dateStyle: "medium" });
}

// A copy of a date, moved by some days (negative = backwards)
function addDays(date, days) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

// Make user-typed text safe to put inside innerHTML.
// Without this, a product named "<b>Hi</b>" would be treated as HTML.
// (Only for text between tags, not for text inside attributes.)
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// The next free id for a list: highest existing id + 1
function nextId(list) {
  let id = 1;
  for (const item of list) {
    if (item.id >= id) id = item.id + 1;
  }
  return id;
}

// A copy of a list, newest first (by date; same date -> last added first)
function newestFirst(list) {
  return list.slice().reverse().sort((a, b) => toDate(b.date) - toDate(a.date));
}

function findProduct(id) {
  return products.find((product) => product.id === id);
}

function findSupplier(id) {
  return suppliers.find((supplier) => supplier.id === id);
}

function findIngredient(id) {
  return ingredients.find((ingredient) => ingredient.id === id);
}

// Get the stock record for a product. If there is none yet (first visit,
// or data saved by an older version of this page), we create one on the
// spot, so the rest of the code never has to worry about a missing record.
function getStock(productId) {
  if (!stock[productId]) {
    stock[productId] = { qty: SAMPLE_STOCK_QTY, threshold: SAMPLE_THRESHOLD };
  }
  return stock[productId];
}

// Add up price x qty for everything in the cart
function cartTotal() {
  let total = 0;
  for (const line of cart) {
    const product = findProduct(line.productId);
    total += product.price * line.qty;
  }
  return total;
}

// Read a whole number (0, 1, 2, ...) from an <input>.
// Returns null when the box is empty, negative, or not a whole number.
function readWholeNumber(input) {
  if (input.value.trim() === "") return null;
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

// Read a number that may have decimals (0.5, 12, 1500.75) from an <input>.
// Returns null when the box is empty, negative, or not a number.
function readNumber(input) {
  if (input.value.trim() === "") return null;
  const value = Number(input.value);
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

// The id chosen in a <select> as a number ("" becomes 0, which matches nothing)
function selectedId(select) {
  return Number(select.value);
}

// Show a short message inside the element with this id.
// Normal messages disappear after 3 seconds, error messages (red) after 6.
function showMessage(elementId, text, isError) {
  const messageEl = byId(elementId);
  messageEl.textContent = text;
  messageEl.classList.toggle("error", Boolean(isError));

  setTimeout(() => {
    // only clear it if a newer message has not replaced it in the meantime
    if (messageEl.textContent === text) messageEl.textContent = "";
  }, isError ? 6000 : 3000);
}

/* ---------------------------------------------------------------------
   5. PRODUCT STOCK CHANGES
   EVERY change to product stock goes through this one function, so the
   stock history is always complete. The caller saves and renders afterwards.

   amount: positive to add stock, negative to remove it
   type:   "Sale", "Refund", "Restock" or "Manual adjustment"
   --------------------------------------------------------------------- */
function changeStock(productId, amount, type) {
  if (amount === 0) return;                     // nothing changed, nothing to record

  const product = findProduct(productId);
  const record  = getStock(productId);
  record.qty += amount;

  stockHistory.push({
    date: new Date().toISOString(),
    productId: productId,
    productName: product ? product.name : "Unknown product",
    type: type,
    change: amount,                             // e.g. -2 for a sale, +10 for a restock
    resulting: record.qty,                      // stock level after this change
  });
}

/* ---------------------------------------------------------------------
   6. CART
   Each action changes the `cart` array, then saves and re-renders.
   --------------------------------------------------------------------- */
function addToCart(productId) {
  const line = cart.find((item) => item.productId === productId);
  if (line) {
    line.qty += 1;                               // already in cart -> add one more
  } else {
    cart.push({ productId: productId, qty: 1 }); // new line in the cart
  }
  saveAndRender();
}

// amount is +1 (plus button) or -1 (minus button)
function changeQty(productId, amount) {
  const line = cart.find((item) => item.productId === productId);
  if (!line) return;

  line.qty += amount;
  if (line.qty <= 0) {
    removeFromCart(productId);                   // going down to 0 removes the line
  } else {
    saveAndRender();
  }
}

function removeFromCart(productId) {
  // keep every line EXCEPT the one with this productId
  cart = cart.filter((item) => item.productId !== productId);
  saveAndRender();
}

/* ---------------------------------------------------------------------
   7. CHECKOUT AND REFUNDS
   --------------------------------------------------------------------- */
function pay() {
  if (cart.length === 0) return;                 // nothing to pay for

  // Step 1: is there enough stock for every line in the cart?
  const problems = [];
  for (const line of cart) {
    const product   = findProduct(line.productId);
    const available = getStock(product.id).qty;
    if (line.qty > available) {
      problems.push(product.name + " (only " + available + " in stock, cart has " + line.qty + ")");
    }
  }
  if (problems.length > 0) {
    showMessage(
      "pay-message",
      "Not enough stock for " + problems.join(", ") + ". Lower the quantity or restock first.",
      true
    );
    return;                                      // block the checkout
  }

  // Step 2: build a "sale" record. We copy the product name and price
  // into the sale, so the history stays correct even if products change.
  const sale = {
    id: nextId(sales),
    date: new Date().toISOString(),              // e.g. "2026-10-27T08:30:00.000Z"
    items: cart.map((line) => {
      const product = findProduct(line.productId);
      return { productId: product.id, name: product.name, price: product.price, qty: line.qty };
    }),
    total: cartTotal(),
    refunded: false,
  };

  // Step 3: take the sold items out of stock (this also writes the stock history)
  for (const line of cart) {
    changeStock(line.productId, -line.qty, "Sale");
  }

  sales.push(sale);                              // add to sales history
  cart = [];                                     // empty the cart
  saveAndRender();

  showMessage("pay-message", "Payment successful! " + formatRupiah(sale.total) + " received.");
}

// Find the product that a sale item refers to. New sales store the
// productId; sales from the first version only stored the name.
function productForSaleItem(item) {
  if (item.productId !== undefined) return findProduct(item.productId);
  return products.find((product) => product.name === item.name);
}

// "Refund" button in the sales history. A sale can only be refunded once.
function refundSale(saleId) {
  const sale = sales.find((item) => item.id === saleId);
  if (!sale || sale.refunded) return;

  const sure = confirm("Refund this sale of " + formatRupiah(sale.total) + "? The items go back into stock.");
  if (!sure) return;

  sale.refunded     = true;
  sale.refundedAt   = new Date().toISOString();
  sale.refundAmount = sale.total;

  // put the sold items back into stock
  for (const item of sale.items) {
    const product = productForSaleItem(item);
    if (product) changeStock(product.id, item.qty, "Refund");
  }

  saveAndRender();
}

function clearHistory() {
  const sure = confirm("Delete all sales history?");
  if (!sure) return;

  sales = [];
  saveAndRender();
}

/* ---------------------------------------------------------------------
   8. INVENTORY: PRODUCTS AND RECIPES
   --------------------------------------------------------------------- */

// Called when the "Add a new product" form is submitted
function addProduct(event) {
  event.preventDefault();                        // a form normally reloads the page; we handle it ourselves

  const name      = byId("new-name").value.trim();
  const category  = byId("new-category").value.trim();
  const price     = readWholeNumber(byId("new-price"));
  const startQty  = readWholeNumber(byId("new-stock"));
  const threshold = readWholeNumber(byId("new-threshold"));
  const costInput = byId("new-cost");
  const cost      = costInput.value.trim() === "" ? null : readNumber(costInput);   // optional

  if (name === "" || category === "" || price === null || startQty === null || threshold === null) {
    showMessage("inventory-message", "Please fill in every field. Numbers must be whole and not negative.", true);
    return;
  }
  if (costInput.value.trim() !== "" && cost === null) {
    showMessage("inventory-message", "The cost must be a number, 0 or more (or leave it empty).", true);
    return;
  }

  const newId = nextId(products);
  products.push({ id: newId, name: name, category: category, price: price, cost: cost, recipe: [] });
  stock[newId] = { qty: 0, threshold: threshold };
  changeStock(newId, startQty, "Manual adjustment");   // records the starting stock

  saveAndRender();
  renderStockFilter();                           // the dropdown needs the new product too
  byId("add-product-form").reset();
  showMessage("inventory-message", name + " added.");
}

// "Save" button in the inventory table: set the stock to an exact number,
// and save the threshold and the cost of the row
function saveProductRow(productId, newQty, newThreshold, newCost) {
  const product = findProduct(productId);
  const record  = getStock(productId);

  record.threshold = newThreshold;
  product.cost     = newCost;                    // null means "no cost known"
  changeStock(productId, newQty - record.qty, "Manual adjustment");

  saveAndRender();
  showMessage("inventory-message", product.name + ": stock is now " + newQty + ".");
}

// "Add stock" button in the inventory table: add an amount to the stock
function restock(productId, amount) {
  const product = findProduct(productId);

  changeStock(productId, amount, "Restock");

  saveAndRender();
  showMessage(
    "inventory-message",
    product.name + ": added " + amount + ", stock is now " + getStock(productId).qty + "."
  );
}

// Recipes: which ingredients go into ONE unit of a product.
// Called when the "Add ingredient" form in the Recipes section is submitted.
function addRecipeLine(event) {
  event.preventDefault();

  const product    = findProduct(selectedId(byId("recipe-product")));
  const ingredient = findIngredient(selectedId(byId("recipe-ingredient")));
  const qty        = readNumber(byId("recipe-qty"));

  if (!product || !ingredient || qty === null || qty === 0) {
    showMessage("recipe-message", "Pick a product and an ingredient, and type a quantity above 0.", true);
    return;
  }

  if (!product.recipe) product.recipe = [];      // older products have no recipe list yet
  const existing = product.recipe.find((line) => line.ingredientId === ingredient.id);
  if (existing) {
    existing.qty = qty;                          // same ingredient again -> just update the quantity
  } else {
    product.recipe.push({ ingredientId: ingredient.id, qty: qty });
  }

  saveAndRender();
  byId("recipe-qty").value = "";
  showMessage("recipe-message", ingredient.name + " saved in the recipe of " + product.name + ".");
}

function removeRecipeLine(productId, ingredientId) {
  const product = findProduct(productId);
  if (!product || !product.recipe) return;

  product.recipe = product.recipe.filter((line) => line.ingredientId !== ingredientId);
  saveAndRender();
}

// Ingredient cost of one unit of a product according to its recipe
// (uses the current ingredient costs; a deleted ingredient counts as 0)
function recipeCost(product) {
  let total = 0;
  for (const line of product.recipe || []) {
    const ingredient = findIngredient(line.ingredientId);
    if (ingredient) total += line.qty * ingredient.cost;
  }
  return total;
}

// What ONE unit of a product costs us, for the dashboard (COGS):
//   recipe if it has one -> otherwise the Cost field -> otherwise null (unknown)
function unitCost(product) {
  if (!product) return null;
  if (product.recipe && product.recipe.length > 0) return recipeCost(product);
  if (typeof product.cost === "number") return product.cost;
  return null;
}

/* ---------------------------------------------------------------------
   9. SUPPLIERS AND INGREDIENTS
   --------------------------------------------------------------------- */
function addSupplier(event) {
  event.preventDefault();

  const name = byId("supplier-name").value.trim();
  if (name === "") {
    showMessage("supplier-message", "Please type the supplier name.", true);
    return;
  }

  suppliers.push({
    id: nextId(suppliers),
    name: name,
    phone: byId("supplier-phone").value.trim(),
    notes: byId("supplier-notes").value.trim(),
  });

  saveAndRender();
  byId("add-supplier-form").reset();
  showMessage("supplier-message", name + " added.");
}

function deleteSupplier(supplierId) {
  const supplier = findSupplier(supplierId);
  if (!supplier) return;
  if (!confirm("Delete supplier " + supplier.name + "?")) return;

  // Saved purchase orders keep the supplier name, so they still show correctly
  suppliers = suppliers.filter((item) => item.id !== supplierId);
  saveAndRender();
}

function addIngredient(event) {
  event.preventDefault();

  const name = byId("ingredient-name").value.trim();
  const unit = byId("ingredient-unit").value.trim();
  const cost = readNumber(byId("ingredient-cost"));

  if (name === "" || unit === "" || cost === null) {
    showMessage("ingredient-message", "Please fill in the name, the unit and a cost of 0 or more.", true);
    return;
  }

  ingredients.push({ id: nextId(ingredients), name: name, unit: unit, cost: cost, stock: 0 });

  saveAndRender();
  byId("add-ingredient-form").reset();
  showMessage("ingredient-message", name + " added.");
}

function deleteIngredient(ingredientId) {
  const ingredient = findIngredient(ingredientId);
  if (!ingredient) return;
  if (!confirm("Delete ingredient " + ingredient.name + "? Recipes that use it will count it as Rp 0.")) return;

  // Purchase orders and waste entries keep the ingredient name, so they still show
  ingredients = ingredients.filter((item) => item.id !== ingredientId);
  saveAndRender();
}

/* ---------------------------------------------------------------------
   10. PURCHASE ORDERS
   The form adds ONE line at a time to purchaseDraft (the current order).
   "Save purchase order" turns the draft into a saved order, adds the
   quantities to the ingredient stock and records a "Purchases" expense.
   --------------------------------------------------------------------- */

// Fill Unit and Cost from the chosen ingredient, then recompute Total.
// The cost is only refilled when a different ingredient is chosen, so a
// cost the user typed by hand is not lost while typing the quantity.
function syncPurchaseLineForm() {
  const ingredient = findIngredient(selectedId(byId("po-ingredient")));
  const costInput  = byId("po-cost");
  const key        = ingredient ? String(ingredient.id) : "";

  if (costInput.dataset.forIngredient !== key) {
    costInput.dataset.forIngredient = key;       // remember which ingredient the cost belongs to
    costInput.value = ingredient ? ingredient.cost : "";
    byId("po-unit").value = ingredient ? ingredient.unit : "";
  }

  const qty  = readNumber(byId("po-qty")) || 0;
  const cost = readNumber(costInput) || 0;
  byId("po-total").value = formatRupiah(qty * cost);
}

// "Add to order" button (the form's submit)
function addPurchaseLine(event) {
  event.preventDefault();

  const ingredient = findIngredient(selectedId(byId("po-ingredient")));
  const qty        = readNumber(byId("po-qty"));
  const cost       = readNumber(byId("po-cost"));

  if (!ingredient || qty === null || qty === 0 || cost === null) {
    showMessage("po-message", "Pick an ingredient, a quantity above 0 and a cost of 0 or more.", true);
    return;
  }

  purchaseDraft.push({
    ingredientId: ingredient.id,
    ingredientName: ingredient.name,
    unit: ingredient.unit,
    qty: qty,
    cost: cost,
    total: qty * cost,
  });

  saveAndRender();
  byId("po-qty").value = "";
  syncPurchaseLineForm();
  showMessage("po-message", ingredient.name + " added to the order.");
}

// lineNumber = position in purchaseDraft (0 = first line)
function removePurchaseLine(lineNumber) {
  purchaseDraft.splice(lineNumber, 1);           // remove 1 item at that position
  saveAndRender();
}

function draftTotal() {
  let total = 0;
  for (const line of purchaseDraft) total += line.total;
  return total;
}

function savePurchaseOrder() {
  const supplier = findSupplier(selectedId(byId("po-supplier")));
  const date     = byId("po-date").value;

  if (purchaseDraft.length === 0) {
    showMessage("po-message", "Add at least one line to the order first.", true);
    return;
  }
  if (!supplier) {
    showMessage("po-message", "Pick a supplier (add one on the Suppliers page first).", true);
    return;
  }
  if (date === "") {
    showMessage("po-message", "Pick a date for the order.", true);
    return;
  }

  const order = {
    id: nextId(purchaseOrders),
    date: date,
    supplierId: supplier.id,
    supplierName: supplier.name,
    lines: purchaseDraft,
    grandTotal: draftTotal(),
  };
  purchaseOrders.push(order);

  // the goods arrive: add every line to the ingredient stock
  for (const line of order.lines) {
    const ingredient = findIngredient(line.ingredientId);
    if (ingredient) ingredient.stock += line.qty;
  }

  // the money leaves: record a "Purchases" expense linked to this order
  expenses.push({
    id: nextId(expenses),
    date: date,
    category: "Purchases",
    description: order.lines.map((line) => line.ingredientName + " " + line.qty + " " + line.unit).join(", "),
    amount: order.grandTotal,
    supplier: supplier.name,
    purchaseOrderId: order.id,
  });

  purchaseDraft = [];                            // start a fresh order
  saveAndRender();
  showMessage(
    "po-message",
    "Purchase order saved: " + formatRupiah(order.grandTotal) + " from " + supplier.name +
    ". Ingredient stock updated and an expense was recorded."
  );
}

function deletePurchaseOrder(orderId) {
  const order = purchaseOrders.find((item) => item.id === orderId);
  if (!order) return;
  if (!confirm("Delete this purchase order of " + formatRupiah(order.grandTotal) + "? Its expense entry is removed too.")) return;

  purchaseOrders = purchaseOrders.filter((item) => item.id !== orderId);
  expenses       = expenses.filter((expense) => expense.purchaseOrderId !== orderId);
  if (expandedOrderId === orderId) expandedOrderId = null;
  saveAndRender();
}

// "Details" button: open (or close) the lines of one saved order
function toggleOrderDetails(orderId) {
  expandedOrderId = expandedOrderId === orderId ? null : orderId;
  renderPurchaseOrders();
}

/* ---------------------------------------------------------------------
   11. EXPENSES
   --------------------------------------------------------------------- */
function addExpense(event) {
  event.preventDefault();

  const date        = byId("expense-date").value;
  const category    = byId("expense-category").value;
  const description = byId("expense-description").value.trim();
  const amount      = readNumber(byId("expense-amount"));

  if (date === "" || description === "" || amount === null) {
    showMessage("expense-message", "Please fill in the date, a description and an amount of 0 or more.", true);
    return;
  }

  expenses.push({
    id: nextId(expenses),
    date: date,
    category: category,
    description: description,
    amount: amount,
  });

  saveAndRender();
  byId("add-expense-form").reset();
  byId("expense-date").value = todayText();      // reset() emptied the date box
  showMessage("expense-message", category + " expense of " + formatRupiah(amount) + " added.");
}

// Only for expenses typed in here; "Purchases" rows have no delete button
function deleteExpense(expenseId) {
  const expense = expenses.find((item) => item.id === expenseId);
  if (!expense || expense.category === "Purchases") return;
  if (!confirm("Delete this expense of " + formatRupiah(expense.amount) + "?")) return;

  expenses = expenses.filter((item) => item.id !== expenseId);
  saveAndRender();
}

/* ---------------------------------------------------------------------
   12. WASTE
   --------------------------------------------------------------------- */
function addWaste(event) {
  event.preventDefault();

  const date       = byId("waste-date").value;
  const ingredient = findIngredient(selectedId(byId("waste-ingredient")));
  const qty        = readNumber(byId("waste-qty"));
  const reason     = byId("waste-reason").value.trim();

  if (date === "" || !ingredient || qty === null || qty === 0 || reason === "") {
    showMessage("waste-message", "Pick an ingredient, a quantity above 0, and type a reason.", true);
    return;
  }

  waste.push({
    id: nextId(waste),
    date: date,
    ingredientId: ingredient.id,
    ingredientName: ingredient.name,
    unit: ingredient.unit,
    qty: qty,
    reason: reason,
    cost: qty * ingredient.cost,                 // what the wasted ingredient cost us
  });
  ingredient.stock -= qty;                       // it is gone from the shelf

  saveAndRender();
  byId("add-waste-form").reset();
  byId("waste-date").value = todayText();
  showMessage("waste-message", "Waste recorded: " + qty + " " + ingredient.unit + " of " + ingredient.name + ".");
}

// Deleting a waste entry puts the quantity back on the shelf
function deleteWaste(wasteId) {
  const entry = waste.find((item) => item.id === wasteId);
  if (!entry) return;
  if (!confirm("Delete this waste entry? The quantity goes back into the ingredient stock.")) return;

  const ingredient = findIngredient(entry.ingredientId);
  if (ingredient) ingredient.stock += entry.qty;

  waste = waste.filter((item) => item.id !== wasteId);
  saveAndRender();
}

/* ---------------------------------------------------------------------
   13. DASHBOARD CALCULATIONS
   --------------------------------------------------------------------- */

// The chosen period as two Date objects: start (included) and end (NOT
// included, i.e. the first moment after the period).
function getPeriod() {
  const choice = byId("period-select").value;
  const now    = new Date();
  const today  = new Date(now.getFullYear(), now.getMonth(), now.getDate());   // today at 00:00

  let start = today;
  let end   = addDays(today, 1);

  if (choice === "week") {
    const daysSinceMonday = (today.getDay() + 6) % 7;   // getDay(): Sunday = 0 ... Saturday = 6
    start = addDays(today, -daysSinceMonday);
    end   = addDays(start, 7);
  }
  if (choice === "month") {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    end   = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  }
  if (choice === "custom") {
    const startText = byId("period-start").value;
    const endText   = byId("period-end").value;
    start = startText ? toDate(startText) : new Date(2000, 0, 1);   // empty = no limit
    end   = endText ? addDays(toDate(endText), 1) : addDays(today, 1);
  }

  return { start: start, end: end };
}

function inPeriod(dateText, period) {
  const date = toDate(dateText);
  return date >= period.start && date < period.end;
}

// All the dashboard numbers for one period, in one object
function calculateDashboard(period) {
  const result = {
    totalSales: 0, orders: 0, refunded: 0, cogs: 0, missingCostItems: 0,
    expenses: 0, waste: 0, purchases: 0,
  };

  for (const sale of sales) {
    if (!inPeriod(sale.date, period)) continue;
    result.totalSales += sale.total;

    if (sale.refunded) {
      result.refunded += sale.total;
      continue;                                  // refunded sales count for nothing else
    }

    result.orders += 1;
    for (const item of sale.items) {
      const cost = unitCost(productForSaleItem(item));
      if (cost === null) {
        result.missingCostItems += item.qty;     // no recipe and no cost -> counted as 0
      } else {
        result.cogs += cost * item.qty;
      }
    }
  }

  for (const expense of expenses) {
    if (inPeriod(expense.date, period) && expense.category !== "Purchases") {
      result.expenses += expense.amount;
    }
  }
  for (const entry of waste) {
    if (inPeriod(entry.date, period)) result.waste += entry.cost;
  }
  for (const order of purchaseOrders) {
    if (inPeriod(order.date, period)) result.purchases += order.grandTotal;
  }

  result.netSales        = result.totalSales - result.refunded;
  result.averageOrder    = result.orders > 0 ? result.netSales / result.orders : 0;
  result.grossProfit     = result.netSales - result.cogs;
  result.estimatedProfit = result.grossProfit - result.expenses - result.waste;
  return result;
}

/* ---------------------------------------------------------------------
   14. RENDERING (turning data into HTML)
   Each render function builds a piece of HTML text from the data and
   puts it into the page with innerHTML.
   --------------------------------------------------------------------- */

function renderProducts() {
  const list = byId("product-list");

  // One card per product. map() gives us a list of HTML strings and
  // join("") glues them together into one big string.
  list.innerHTML = products.map((product) => {
    const record   = getStock(product.id);
    const lowClass = record.qty <= record.threshold ? " low" : "";
    return `
      <div class="product-card">
        <span class="category">${escapeHtml(product.category)}</span>
        <h3>${escapeHtml(product.name)}</h3>
        <p class="price">${formatRupiah(product.price)}</p>
        <p class="stock${lowClass}">Stock: ${record.qty}</p>
        <button class="btn btn-primary" data-action="add" data-id="${product.id}">
          Add to cart
        </button>
      </div>
    `;
  }).join("");
}

function renderCart() {
  const tbody    = byId("cart-items");
  const emptyMsg = byId("cart-empty");
  const total    = cartTotal();

  tbody.innerHTML = cart.map((line) => {
    const product   = findProduct(line.productId);
    const available = getStock(product.id).qty;

    // warn right away when the cart holds more than we have in stock
    const warning = line.qty > available
      ? `<div class="cart-warning">only ${available} in stock</div>`
      : "";

    return `
      <tr>
        <td>${escapeHtml(product.name)}${warning}</td>
        <td>${formatRupiah(product.price)}</td>
        <td class="qty">
          <button class="btn btn-small" data-action="minus" data-id="${product.id}">-</button>
          <span>${line.qty}</span>
          <button class="btn btn-small" data-action="plus" data-id="${product.id}">+</button>
        </td>
        <td>${formatRupiah(product.price * line.qty)}</td>
        <td>
          <button class="btn btn-small btn-danger" data-action="remove" data-id="${product.id}">Remove</button>
        </td>
      </tr>
    `;
  }).join("");

  // Show "Your cart is empty." only when there is nothing in it
  emptyMsg.hidden = cart.length > 0;

  byId("cart-total").textContent     = formatRupiah(total);
  byId("checkout-total").textContent = formatRupiah(total);
  byId("pay-button").disabled        = cart.length === 0;

  // Number of items shown next to "Cart" in the top menu
  const count = cart.reduce((sum, line) => sum + line.qty, 0);
  byId("cart-count").textContent = count;
}

function renderSales() {
  const tbody    = byId("sales-list");
  const emptyMsg = byId("history-empty");

  tbody.innerHTML = newestFirst(sales).map((sale) => {
    // e.g. "Kopi Hitam x2, Roti Bakar x1"
    const itemText = sale.items
      .map((item) => escapeHtml(item.name) + " x" + item.qty)
      .join(", ");

    const status = sale.refunded
      ? `<span class="badge">Refunded ${formatDate(sale.refundedAt)}</span>`
      : `<button class="btn btn-small" data-action="refund" data-id="${sale.id}">Refund</button>`;

    return `
      <tr>
        <td class="nowrap">${formatDate(sale.date)}</td>
        <td>${itemText}</td>
        <td class="${sale.refunded ? "refunded" : ""}">${formatRupiah(sale.total)}</td>
        <td>${status}</td>
      </tr>
    `;
  }).join("");

  emptyMsg.hidden = sales.length > 0;
  byId("clear-history-button").hidden = sales.length === 0;
}

function renderInventory() {
  const tbody = byId("inventory-list");

  tbody.innerHTML = products.map((product) => {
    const record    = getStock(product.id);
    const isLow     = record.qty <= record.threshold;   // at or below the threshold -> orange row
    const costValue = typeof product.cost === "number" ? product.cost : "";

    return `
      <tr class="${isLow ? "low-stock" : ""}">
        <td>${escapeHtml(product.name)}</td>
        <td>${escapeHtml(product.category)}</td>
        <td class="nowrap">
          <input class="stock-input" type="number" min="0" step="1" value="${record.qty}">
          <button class="btn btn-small" data-action="save-stock" data-id="${product.id}">Save</button>
        </td>
        <td>
          <input class="threshold-input" type="number" min="0" step="1" value="${record.threshold}">
        </td>
        <td>
          <input class="cost-input" type="number" min="0" step="any" value="${costValue}" placeholder="none">
        </td>
        <td class="nowrap">
          <input class="restock-input" type="number" min="1" step="1" placeholder="amount">
          <button class="btn btn-small btn-primary" data-action="restock" data-id="${product.id}">Add stock</button>
        </td>
      </tr>
    `;
  }).join("");
}

// The recipe table for the product chosen in the Recipes dropdown
function renderRecipes() {
  const product  = findProduct(selectedId(byId("recipe-product")));
  const tbody    = byId("recipe-list");
  const emptyMsg = byId("recipe-empty");
  const lines    = product && product.recipe ? product.recipe : [];

  tbody.innerHTML = lines.map((line) => {
    const ingredient = findIngredient(line.ingredientId);
    const name = ingredient ? ingredient.name : "(deleted ingredient)";
    const unit = ingredient ? ingredient.unit : "";
    const cost = ingredient ? ingredient.cost : 0;
    return `
      <tr>
        <td>${escapeHtml(name)}</td>
        <td>${line.qty} ${escapeHtml(unit)}</td>
        <td>${formatRupiah(cost)}</td>
        <td>${formatRupiah(line.qty * cost)}</td>
        <td>
          <button class="btn btn-small btn-danger" data-action="remove-recipe-line" data-id="${line.ingredientId}">Remove</button>
        </td>
      </tr>
    `;
  }).join("");

  emptyMsg.hidden = lines.length > 0;
  byId("recipe-cost").textContent = formatRupiah(product ? recipeCost(product) : 0);
}

// The dropdown above the stock history: "All products" + one option per product.
// Only needs re-drawing when the product list changes.
function renderStockFilter() {
  const select  = byId("stock-filter");
  const current = select.value;                  // remember the current choice

  select.innerHTML =
    '<option value="all">All products</option>' +
    products.map((product) => `<option value="${product.id}">${escapeHtml(product.name)}</option>`).join("");

  select.value = current || "all";               // put the choice back
}

function renderStockHistory() {
  const tbody    = byId("stock-history-list");
  const emptyMsg = byId("stock-history-empty");
  const filter   = byId("stock-filter").value;   // "all" or a product id (as text)

  let entries = newestFirst(stockHistory);
  if (filter !== "all") {
    entries = entries.filter((entry) => String(entry.productId) === filter);
  }

  tbody.innerHTML = entries.map((entry) => {
    const sign       = entry.change > 0 ? "+" : "";          // show "+10" and "-2"
    const colorClass = entry.change > 0 ? "plus" : "minus";
    return `
      <tr>
        <td class="nowrap">${formatDate(entry.date)}</td>
        <td>${escapeHtml(entry.productName)}</td>
        <td>${entry.type}</td>
        <td class="${colorClass}">${sign}${entry.change}</td>
        <td>${entry.resulting}</td>
      </tr>
    `;
  }).join("");

  emptyMsg.hidden = entries.length > 0;
}

// Fill a <select> with one option per item ({ id, name }). Keeps the
// current choice if it still exists; shows emptyText when the list is empty.
function fillSelect(select, items, emptyText) {
  const current = select.value;

  if (items.length === 0) {
    select.innerHTML = `<option value="">${emptyText}</option>`;
    return;
  }

  select.innerHTML = items
    .map((item) => `<option value="${item.id}">${escapeHtml(item.name)}</option>`)
    .join("");

  select.value = current;
  if (select.value === "") select.selectedIndex = 0;   // old choice is gone -> pick the first
}

// All the dropdowns that list suppliers, ingredients or products
function renderSelects() {
  fillSelect(byId("po-supplier"),       suppliers,   "add a supplier first");
  fillSelect(byId("po-ingredient"),     ingredients, "add an ingredient first");
  fillSelect(byId("waste-ingredient"),  ingredients, "add an ingredient first");
  fillSelect(byId("recipe-ingredient"), ingredients, "add an ingredient first");
  fillSelect(byId("recipe-product"),    products,    "no products");
}

function renderSuppliers() {
  const tbody = byId("supplier-list");

  tbody.innerHTML = suppliers.map((supplier) => `
    <tr>
      <td>${escapeHtml(supplier.name)}</td>
      <td>${escapeHtml(supplier.phone)}</td>
      <td>${escapeHtml(supplier.notes)}</td>
      <td>
        <button class="btn btn-small btn-danger" data-action="delete-supplier" data-id="${supplier.id}">Delete</button>
      </td>
    </tr>
  `).join("");

  byId("supplier-empty").hidden = suppliers.length > 0;
}

function renderIngredients() {
  const tbody = byId("ingredient-list");

  tbody.innerHTML = ingredients.map((ingredient) => `
    <tr>
      <td>${escapeHtml(ingredient.name)}</td>
      <td>${escapeHtml(ingredient.unit)}</td>
      <td>${formatRupiah(ingredient.cost)}</td>
      <td class="${ingredient.stock < 0 ? "negative" : ""}">${ingredient.stock} ${escapeHtml(ingredient.unit)}</td>
      <td>
        <button class="btn btn-small btn-danger" data-action="delete-ingredient" data-id="${ingredient.id}">Delete</button>
      </td>
    </tr>
  `).join("");

  byId("ingredient-empty").hidden = ingredients.length > 0;
}

// The lines of the purchase order being built right now
function renderPurchaseDraft() {
  const tbody = byId("po-draft-list");

  tbody.innerHTML = purchaseDraft.map((line, index) => `
    <tr>
      <td>${escapeHtml(line.ingredientName)}</td>
      <td>${line.qty} ${escapeHtml(line.unit)}</td>
      <td>${formatRupiah(line.cost)}</td>
      <td>${formatRupiah(line.total)}</td>
      <td>
        <button class="btn btn-small btn-danger" data-action="remove-po-line" data-id="${index}">Remove</button>
      </td>
    </tr>
  `).join("");

  byId("po-draft-empty").hidden = purchaseDraft.length > 0;
  byId("po-grand-total").textContent = formatRupiah(draftTotal());
  byId("save-po-button").disabled = purchaseDraft.length === 0;
}

function renderPurchaseOrders() {
  const tbody = byId("po-list");

  tbody.innerHTML = newestFirst(purchaseOrders).map((order) => {
    const isOpen = order.id === expandedOrderId;

    let html = `
      <tr>
        <td class="nowrap">${formatDate(order.date)}</td>
        <td>${escapeHtml(order.supplierName)}</td>
        <td>${order.lines.length} line(s)</td>
        <td>${formatRupiah(order.grandTotal)}</td>
        <td class="nowrap">
          <button class="btn btn-small" data-action="po-details" data-id="${order.id}">${isOpen ? "Hide" : "Details"}</button>
          <button class="btn btn-small btn-danger" data-action="delete-po" data-id="${order.id}">Delete</button>
        </td>
      </tr>
    `;

    // An extra row with the order lines, only for the opened order
    if (isOpen) {
      const linesHtml = order.lines.map((line) => `
        <tr>
          <td>${escapeHtml(line.ingredientName)}</td>
          <td>${line.qty} ${escapeHtml(line.unit)}</td>
          <td>${formatRupiah(line.cost)}</td>
          <td>${formatRupiah(line.total)}</td>
        </tr>
      `).join("");

      html += `
        <tr class="details-row">
          <td colspan="5">
            <table>
              <thead>
                <tr><th>Ingredient</th><th>QTY</th><th>Cost per unit</th><th>Total</th></tr>
              </thead>
              <tbody>${linesHtml}</tbody>
            </table>
          </td>
        </tr>
      `;
    }
    return html;
  }).join("");

  byId("po-empty").hidden = purchaseOrders.length > 0;
}

function renderExpenses() {
  const tbody = byId("expense-list");

  tbody.innerHTML = newestFirst(expenses).map((expense) => {
    const isPurchase = expense.category === "Purchases";

    // Purchases come from purchase orders and are managed there
    const action = isPurchase
      ? `<span class="muted">from purchase order</span>`
      : `<button class="btn btn-small btn-danger" data-action="delete-expense" data-id="${expense.id}">Delete</button>`;

    const supplierText = expense.supplier ? escapeHtml(expense.supplier) + ": " : "";

    return `
      <tr>
        <td class="nowrap">${formatDate(expense.date)}</td>
        <td>${escapeHtml(expense.category)}</td>
        <td>${supplierText}${escapeHtml(expense.description)}</td>
        <td>${formatRupiah(expense.amount)}</td>
        <td>${action}</td>
      </tr>
    `;
  }).join("");

  byId("expense-empty").hidden = expenses.length > 0;
}

function renderWaste() {
  const tbody = byId("waste-list");

  tbody.innerHTML = newestFirst(waste).map((entry) => `
    <tr>
      <td class="nowrap">${formatDate(entry.date)}</td>
      <td>${escapeHtml(entry.ingredientName)}</td>
      <td>${entry.qty} ${escapeHtml(entry.unit)}</td>
      <td>${escapeHtml(entry.reason)}</td>
      <td>${formatRupiah(entry.cost)}</td>
      <td>
        <button class="btn btn-small btn-danger" data-action="delete-waste" data-id="${entry.id}">Delete</button>
      </td>
    </tr>
  `).join("");

  byId("waste-empty").hidden = waste.length > 0;
}

// Put a money amount into a dashboard card (red when negative)
function setMoney(elementId, amount) {
  const el = byId(elementId);
  el.textContent = formatRupiah(amount);
  el.classList.toggle("negative", amount < 0);
}

function renderDashboard() {
  const choice = byId("period-select").value;
  byId("custom-dates").hidden = choice !== "custom";   // date boxes only for "Custom range"

  const period  = getPeriod();
  const numbers = calculateDashboard(period);

  // period.end is the first moment AFTER the period, so show the day before it
  const lastDay = new Date(period.end.getTime() - 1);
  byId("period-label").textContent = formatDay(period.start) + " to " + formatDay(lastDay);

  setMoney("dash-total-sales",  numbers.totalSales);
  byId("dash-orders").textContent = numbers.orders;
  setMoney("dash-aov",          numbers.averageOrder);
  setMoney("dash-refunded",     numbers.refunded);
  setMoney("dash-net-sales",    numbers.netSales);
  setMoney("dash-cogs",         numbers.cogs);
  setMoney("dash-gross-profit", numbers.grossProfit);
  setMoney("dash-expenses",     numbers.expenses);
  setMoney("dash-waste",        numbers.waste);
  setMoney("dash-profit",       numbers.estimatedProfit);
  setMoney("dash-purchases",    numbers.purchases);

  byId("dash-cogs-note").textContent = numbers.missingCostItems > 0
    ? numbers.missingCostItems + " sold item(s) had no recipe or cost and were counted as Rp 0."
    : "";
}

// Save every list to localStorage
function saveAll() {
  saveToStorage(KEYS.products,       products);
  saveToStorage(KEYS.stock,          stock);
  saveToStorage(KEYS.stockHistory,   stockHistory);
  saveToStorage(KEYS.cart,           cart);
  saveToStorage(KEYS.sales,          sales);
  saveToStorage(KEYS.suppliers,      suppliers);
  saveToStorage(KEYS.ingredients,    ingredients);
  saveToStorage(KEYS.purchaseOrders, purchaseOrders);
  saveToStorage(KEYS.purchaseDraft,  purchaseDraft);
  saveToStorage(KEYS.expenses,       expenses);
  saveToStorage(KEYS.waste,          waste);
}

// Redraw every part of the page from the data
function renderAll() {
  renderSelects();                               // dropdowns first: other parts read them
  renderProducts();
  renderCart();
  renderSales();
  renderInventory();
  renderRecipes();
  renderStockHistory();
  renderSuppliers();
  renderIngredients();
  renderPurchaseDraft();
  renderPurchaseOrders();
  renderExpenses();
  renderWaste();
  renderDashboard();
  syncPurchaseLineForm();
}

function saveAndRender() {
  saveAll();
  renderAll();
}

/* ---------------------------------------------------------------------
   15. PAGES
   The address ends with a #hash (for example index.html#dashboard). We
   look up the section with that id, read its data-page, and show only
   the sections that have the same data-page. Products, Cart and Checkout
   share the page "pos", so the cashier sees them together.
   --------------------------------------------------------------------- */
function showPage() {
  const targetId = location.hash.replace("#", "") || DEFAULT_PAGE;
  const target   = byId(targetId);
  const page     = target && target.dataset.page ? target.dataset.page : byId(DEFAULT_PAGE).dataset.page;

  for (const section of document.querySelectorAll("main > section")) {
    section.hidden = section.dataset.page !== page;
  }

  // underline the link of the page we are on
  for (const link of document.querySelectorAll(".topbar nav a")) {
    link.classList.toggle("active", link.getAttribute("href") === "#" + targetId);
  }

  // Scroll so the section starts just below the sticky top bar
  // (the bar is taller on phones, where the links wrap onto several lines)
  if (target && !target.hidden) {
    const topbarHeight = document.querySelector(".topbar").offsetHeight;
    const sectionTop   = target.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, sectionTop - topbarHeight - 16);
  }
}

/* ---------------------------------------------------------------------
   16. EVENT LISTENERS (reacting to clicks and form submits)

   Buttons that are created by JavaScript (inside tables and cards) all
   carry data-action and data-id. Instead of attaching a listener to every
   button, we listen on <main> once and look at which button was clicked.
   This trick is called "event delegation".
   --------------------------------------------------------------------- */
function handleAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;                           // the click was not on one of our buttons

  const action = button.dataset.action;
  const id     = Number(button.dataset.id);      // dataset values are text, so convert
  const row    = button.closest("tr");           // the table row the button is in (if any)

  // products and cart
  if (action === "add")    addToCart(id);
  if (action === "plus")   changeQty(id, +1);
  if (action === "minus")  changeQty(id, -1);
  if (action === "remove") removeFromCart(id);

  // sales history
  if (action === "refund") refundSale(id);

  // inventory table
  if (action === "save-stock") {
    const qty       = readWholeNumber(row.querySelector(".stock-input"));
    const threshold = readWholeNumber(row.querySelector(".threshold-input"));
    const costInput = row.querySelector(".cost-input");
    const cost      = costInput.value.trim() === "" ? null : readNumber(costInput);
    if (qty === null || threshold === null || (costInput.value.trim() !== "" && cost === null)) {
      showMessage("inventory-message", "Stock and threshold must be whole numbers, 0 or more. Cost must be a number or empty.", true);
      return;
    }
    saveProductRow(id, qty, threshold, cost);
  }
  if (action === "restock") {
    const amount = readWholeNumber(row.querySelector(".restock-input"));
    if (amount === null || amount === 0) {
      showMessage("inventory-message", "Type how many to add (a whole number above 0).", true);
      return;
    }
    restock(id, amount);
  }

  // recipes (id = the ingredient id; the product comes from the dropdown)
  if (action === "remove-recipe-line") removeRecipeLine(selectedId(byId("recipe-product")), id);

  // suppliers and ingredients
  if (action === "delete-supplier")   deleteSupplier(id);
  if (action === "delete-ingredient") deleteIngredient(id);

  // purchase orders (for remove-po-line, id is the line number)
  if (action === "remove-po-line") removePurchaseLine(id);
  if (action === "po-details")     toggleOrderDetails(id);
  if (action === "delete-po")      deletePurchaseOrder(id);

  // expenses and waste
  if (action === "delete-expense") deleteExpense(id);
  if (action === "delete-waste")   deleteWaste(id);
}

document.querySelector("main").addEventListener("click", handleAction);

// Fixed buttons
byId("pay-button").addEventListener("click", pay);
byId("clear-history-button").addEventListener("click", clearHistory);
byId("save-po-button").addEventListener("click", savePurchaseOrder);

// Forms
byId("add-product-form").addEventListener("submit", addProduct);
byId("add-recipe-line-form").addEventListener("submit", addRecipeLine);
byId("add-supplier-form").addEventListener("submit", addSupplier);
byId("add-ingredient-form").addEventListener("submit", addIngredient);
byId("po-line-form").addEventListener("submit", addPurchaseLine);
byId("add-expense-form").addEventListener("submit", addExpense);
byId("add-waste-form").addEventListener("submit", addWaste);

// Dropdowns and boxes that change what is shown
byId("stock-filter").addEventListener("change", renderStockHistory);
byId("recipe-product").addEventListener("change", renderRecipes);
byId("po-ingredient").addEventListener("change", syncPurchaseLineForm);
byId("po-qty").addEventListener("input", syncPurchaseLineForm);
byId("po-cost").addEventListener("input", syncPurchaseLineForm);
byId("period-select").addEventListener("change", renderDashboard);
byId("period-start").addEventListener("change", renderDashboard);
byId("period-end").addEventListener("change", renderDashboard);

// The #hash in the address changed (a navigation link was clicked)
window.addEventListener("hashchange", showPage);

/* ---------------------------------------------------------------------
   17. START
   --------------------------------------------------------------------- */
byId("po-date").value      = todayText();        // date boxes start on today
byId("expense-date").value = todayText();
byId("waste-date").value   = todayText();
byId("period-start").value = todayText();
byId("period-end").value   = todayText();

saveAll();            // on the first visit this writes the sample products and stock
renderStockFilter();
renderAll();
showPage();
