// Inventory: stock items, which dishes use them, and the low-stock warning.
// A dish linked to stock items shows as sold out once any of them can't cover one more plate.
// Dishes with no links work as before (only the manual sold-out switch on the Menu tab).
import { CONFIG, nowLocal, addDays } from './config.js';
import { CATEGORIES, MENU, MENU_BY_ID } from './menu.js';
import { json, fail, clean, readBody, isDate } from './util.js';

const round = (n) => Math.round(n * 1000) / 1000;
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const MAX_QTY = 1e6;

// The inventory tables come from worker/schema.sql. Until that has been run on the live database,
// everything here quietly does nothing, so a deploy before the schema step can't break the menu or orders.
let ready = false;
export async function stockReady(env) {
  if (ready) return true;
  try {
    const { n } = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('inventory', 'menu_stock', 'order_stock')"
    ).first();
    ready = n === 3;
  } catch { ready = false; }
  return ready;
}

// Stock items can also be sold on their own (a drink, a dessert, a packet to take home): give one a price
// and it shows on the order page and in the staff New order panel, in the section staff pick for it.
// Those columns are added to the live table by the worker the first time, so no schema step is needed.
let sellColsMade = false;
async function ensureSellCols(env) {
  if (sellColsMade) return;
  const { results } = await env.DB.prepare('PRAGMA table_info(inventory)').all();
  const have = new Set(results.map((r) => r.name));
  const add = [['price', 'REAL'], ['section', 'TEXT'], ['veg', 'INTEGER']].filter(([c]) => !have.has(c));
  for (const [c, type] of add) {
    try { await env.DB.prepare(`ALTER TABLE inventory ADD COLUMN ${c} ${type}`).run(); }
    catch (e) { if (!String(e).includes('duplicate column')) throw e; } // another request added it first
  }
  sellColsMade = true;
}

// Dishes sold straight from stock have ids like stock-7 (7 = the stock item's id). One order line takes one unit.
export const STOCK_DISH = 'stock-';
const MORE = 'More';
const plain = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'more';

// Everything about stock in two queries: { ready, items: Map(id -> item), links: [{ item_id, inv_id, per }] }
export async function loadStock(env) {
  if (!(await stockReady(env))) return { ready: false, items: new Map(), links: [] };
  await ensureSellCols(env);
  const [inv, links] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, unit, qty, low_at, updated_at, price, section, veg FROM inventory ORDER BY name COLLATE NOCASE'),
    env.DB.prepare('SELECT item_id, inv_id, per FROM menu_stock'),
  ]);
  const items = new Map(inv.results.map((r) => [r.id, r]));
  await autoLink(env, items, links.results);
  return {
    ready: true,
    items,
    links: [
      ...links.results.filter((l) => MENU_BY_ID[l.item_id]),
      // A stock item on sale is its own dish, using one unit of itself per order
      ...[...items.values()].filter((it) => it.price > 0 && !MENU.some((m) => plain(m.name) === plain(it.name))).map((it) => ({ item_id: STOCK_DISH + it.id, inv_id: it.id, per: 1 })),
    ],
  };
}

// Dishes marked autoStock in menu.js (the desserts) are linked, once, to the stock item with the same name
// (case, spaces and punctuation ignored), one per plate. After that staff can change the link on the Inventory tab.
let autoTried = 0;
async function autoLink(env, items, links) {
  const todo = MENU.filter((m) => m.autoStock && !links.some((l) => l.item_id === m.id));
  if (!todo.length || Date.now() - autoTried < 60000) return; // a dish with no stock item yet is looked for once a minute
  autoTried = Date.now();
  await ensureMoves(env); // makes the settings table
  const done = new Set((await env.DB.prepare("SELECT key FROM settings WHERE key LIKE 'autolink:%'").all()).results.map((r) => r.key));
  const st = [];
  for (const m of todo) {
    if (done.has('autolink:' + m.id)) continue;
    const it = [...items.values()].find((x) => plain(x.name) === plain(m.name));
    if (!it) continue;
    st.push(env.DB.prepare('INSERT OR IGNORE INTO menu_stock (item_id, inv_id, per) VALUES (?, ?, 1)').bind(m.id, it.id));
    st.push(env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, '1')").bind('autolink:' + m.id));
    links.push({ item_id: m.id, inv_id: it.id, per: 1 });
  }
  if (st.length) await env.DB.batch(st);
}

// The whole order menu: the dishes in menu.js plus every stock item that has a price.
// A section name that matches a menu tab (say "Add ons") goes in that tab; any other name gets its own tab at the end.
export function fullMenu(stock) {
  const categories = [...CATEGORIES];
  const catFor = (name) => {
    name = String(name || '').trim() || MORE;
    const id = 'sec-' + slug(name);
    let c = categories.find((x) => x.name.toLowerCase() === name.toLowerCase() || x.id === id);
    if (!c) categories.push((c = { id, name }));
    return c.id;
  };
  // A priced stock item with the same name as a menu.js dish is that dish, so it isn't listed twice
  const dishNames = new Set(MENU.map((m) => plain(m.name)));
  const extra = [...stock.items.values()].filter((it) => it.price > 0 && !dishNames.has(plain(it.name))).map((it) => ({
    id: STOCK_DISH + it.id, cat: catFor(it.section), name: it.name, price: it.price,
    veg: it.veg == null ? null : !!it.veg, desc: '', fromStock: true,
  }));
  const items = [...MENU, ...extra];
  const byId = Object.assign(Object.create(null), MENU_BY_ID, Object.fromEntries(extra.map((m) => [m.id, m])));
  return { categories: categories.filter((c) => items.some((m) => m.cat === c.id)), items, byId };
}

const lowAt = (it) => (it.low_at == null ? CONFIG.lowStockAt : it.low_at);
export const isLow = (it) => it.qty <= lowAt(it);

// Stock items at or below their warning level, for the banner on the staff page
export const lowStock = (stock) => [...stock.items.values()].filter(isLow).map((it) => ({ id: it.id, name: it.name, qty: it.qty, unit: it.unit }));

// How many plates of a dish the stock can still make (Infinity for dishes not linked to stock)
export function platesLeft(stock, dishId) {
  let left = Infinity;
  for (const l of stock.links) {
    if (l.item_id !== dishId) continue;
    const it = stock.items.get(l.inv_id);
    if (!it || !(l.per > 0)) continue;
    left = Math.min(left, Math.floor(round(it.qty / l.per)));
  }
  return Math.max(0, left);
}

// Dish ids the stock can't make even one more of
export function stockOutIds(stock) {
  return new Set(fullMenu(stock).items.filter((m) => platesLeft(stock, m.id) < 1).map((m) => m.id));
}

// Total of each stock item an order needs: { invId: amount }
export function needsFor(stock, lines) {
  const need = {};
  for (const line of lines) {
    for (const l of stock.links) {
      if (l.item_id !== line.id || !stock.items.has(l.inv_id)) continue;
      need[l.inv_id] = round((need[l.inv_id] || 0) + l.per * line.qty);
    }
  }
  return need;
}

// Null when the stock covers the order, or a guest-facing error response when it does not
export function stockProblem(stock, lines) {
  const out = [], short = [];
  for (const line of lines) {
    const left = platesLeft(stock, line.id);
    if (left < 1) out.push(line);
    else if (line.qty > left) short.push(`only ${left} ${line.name}`);
  }
  if (out.length) {
    return fail('sold_out', `Sorry, ${out.map((l) => l.name).join(', ')} just sold out. We took it out of your order, so check it and send again.`, 409, { soldOut: out.map((l) => l.id) });
  }
  if (short.length) return fail('short', `Sorry, we have ${short.join(' and ')} left. Lower the number and send again.`, 409);
  const need = needsFor(stock, lines);
  const tight = Object.keys(need).map(Number).filter((id) => need[id] > stock.items.get(id).qty + 1e-9);
  if (tight.length) {
    return fail('short', `Sorry, we don't have enough ${tight.map((id) => stock.items.get(id).name).join(', ')} left for all of this order. Take a dish out and send again.`, 409);
  }
  return null;
}

// Statements that go in the same transaction as a new order. The order insert itself is made conditional
// on the stock (see orders.js), and these only run when that order row exists, so two guests can't take
// the last packet at once.
export function orderStockStatements(env, code, need) {
  const j = JSON.stringify(need);
  return [
    env.DB.prepare(
      'INSERT INTO order_stock (order_id, inv_id, qty) SELECT o.id, CAST(j.key AS INTEGER), j.value FROM orders o, json_each(?1) j WHERE o.code = ?2'
    ).bind(j, code),
    env.DB.prepare(
      `UPDATE inventory SET qty = ROUND(qty - (SELECT j.value FROM json_each(?1) j WHERE CAST(j.key AS INTEGER) = inventory.id), 3), updated_at = datetime('now')
       WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(?1)) AND EXISTS (SELECT 1 FROM orders WHERE code = ?2)`
    ).bind(j, code),
  ];
}

// SQL condition: true when every stock item in ?1 (a JSON object of id -> amount) has enough
export const ENOUGH_STOCK = `NOT EXISTS (SELECT 1 FROM json_each(?1) j JOIN inventory i ON i.id = CAST(j.key AS INTEGER) WHERE i.qty + 1e-9 < j.value)`;

// After an order changes status: a cancel puts its stock back, and reopening a cancelled order takes it again.
// Each step checks the order's current status and the returned flag, so running it twice changes nothing.
export function statusStockStatements(env, orderId) {
  const isCancelled = 'EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND status = \'cancelled\')';
  const notCancelled = 'EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND status != \'cancelled\')';
  const move = (sign, flag, cond) => [
    env.DB.prepare(
      `UPDATE inventory SET qty = ROUND(qty ${sign} (SELECT SUM(s.qty) FROM order_stock s WHERE s.order_id = ?1 AND s.inv_id = inventory.id AND s.returned = ${flag}), 3),
       updated_at = datetime('now')
       WHERE id IN (SELECT inv_id FROM order_stock WHERE order_id = ?1 AND returned = ${flag}) AND ${cond}`
    ).bind(orderId),
    env.DB.prepare(`UPDATE order_stock SET returned = ${1 - flag} WHERE order_id = ?1 AND returned = ${flag} AND ${cond}`).bind(orderId),
  ];
  return [...move('+', 0, isCancelled), ...move('-', 1, notCancelled)];
}

// ---- stock log: what came in and what was taken out, so staff can see had / added / used / left ----
// Orders already record what they took (order_stock). Restocks, +/- taps and edited counts go in stock_moves.
// The worker makes the table itself the first time, so no schema step is needed for it.
let movesMade = false;
async function ensureMoves(env) {
  if (movesMade) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS stock_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, inv_id INTEGER NOT NULL, day TEXT NOT NULL,
      kind TEXT NOT NULL, qty REAL NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS stock_moves_by_day ON stock_moves (day, inv_id)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
    // The first day the log was kept: before it, only usage is known, not restocks
    env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('stock_log_since', ?)").bind(nowLocal().date),
  ]);
  movesMade = true;
}

// A statement that logs the change "new qty minus current qty" for one item. Put it in the same batch,
// before the UPDATE that sets the new qty. newQty is SQL using the item's current qty column.
function logMove(env, invId, kind, newQtySql, ...binds) {
  return env.DB.prepare(
    `INSERT INTO stock_moves (inv_id, day, kind, qty) SELECT id, ?, ?, ROUND((${newQtySql}) - qty, 3) FROM inventory WHERE id = ? AND ROUND((${newQtySql}) - qty, 3) != 0`
  ).bind(nowLocal().date, kind, ...binds, invId, ...binds);
}

// For each stock item over the days from..to: had at the start, added (restocks), removed (waste or fixed counts),
// used by orders, and left at the end. Worked back from today's count, so it always adds up to the live stock.
export async function stockReport(env, url) {
  if (!(await stockReady(env))) return notReady();
  await ensureMoves(env);
  const to = url.searchParams.get('to') || nowLocal().date;
  let days = parseInt(url.searchParams.get('days'), 10);
  if (!isDate(to)) return fail('date', 'Pick a valid date.');
  if (!(days >= 1 && days <= 92)) days = 1;
  const from = addDays(to, 1 - days);
  const [inv, used, moves, since] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, unit, qty FROM inventory ORDER BY name COLLATE NOCASE'),
    // Stock taken by orders, by item: in the range, and after it (to work back to the range's end)
    env.DB.prepare(`SELECT s.inv_id, SUM(CASE WHEN o.day BETWEEN ?1 AND ?2 THEN s.qty ELSE 0 END) AS inr, SUM(CASE WHEN o.day > ?2 THEN s.qty ELSE 0 END) AS after
      FROM order_stock s JOIN orders o ON o.id = s.order_id WHERE s.returned = 0 AND o.day >= ?1 GROUP BY s.inv_id`).bind(from, to),
    env.DB.prepare(`SELECT inv_id, SUM(CASE WHEN day BETWEEN ?1 AND ?2 AND qty > 0 THEN qty ELSE 0 END) AS added,
      SUM(CASE WHEN day BETWEEN ?1 AND ?2 AND qty < 0 THEN -qty ELSE 0 END) AS removed, SUM(CASE WHEN day > ?2 THEN qty ELSE 0 END) AS after
      FROM stock_moves WHERE day >= ?1 GROUP BY inv_id`).bind(from, to),
    env.DB.prepare("SELECT value FROM settings WHERE key = 'stock_log_since'"),
  ]);
  const u = Object.fromEntries(used.results.map((r) => [r.inv_id, r]));
  const m = Object.fromEntries(moves.results.map((r) => [r.inv_id, r]));
  const logSince = since.results[0] ? since.results[0].value : nowLocal().date;
  const items = inv.results.map((it) => {
    const uu = u[it.id] || {}, mm = m[it.id] || {};
    const usedIn = round(uu.inr || 0), added = round(mm.added || 0), removed = round(mm.removed || 0);
    const left = round(Math.max(0, it.qty + (uu.after || 0) - (mm.after || 0)));
    return { id: it.id, name: it.name, unit: it.unit, had: round(left - added + removed + usedIn), added, removed, used: usedIn, left };
  });
  return json({ ok: true, from, to, days, logSince, complete: from >= logSince, items });
}

// ---- staff routes ----

function view(stock) {
  const uses = {};
  stock.links.filter((l) => MENU_BY_ID[l.item_id]).forEach((l) => (uses[l.inv_id] ||= []).push({ item: l.item_id, per: l.per }));
  return {
    ok: true,
    ready: stock.ready,
    lowStockAt: CONFIG.lowStockAt,
    items: [...stock.items.values()].map((it) => ({
      id: it.id, name: it.name, unit: it.unit, qty: it.qty, lowAt: it.low_at, low: isLow(it), updatedAt: it.updated_at, uses: uses[it.id] || [],
      price: it.price > 0 ? it.price : null, section: it.section || '', veg: it.veg == null ? null : !!it.veg,
    })),
    menu: MENU.map((m) => ({ id: m.id, cat: m.cat, name: m.name, platesLeft: Number.isFinite(platesLeft(stock, m.id)) ? platesLeft(stock, m.id) : null })),
    categories: CATEGORIES,
    // Section names already in use, offered when staff put a stock item on sale
    sections: [...CATEGORIES.map((c) => c.name), ...[...stock.items.values()].map((it) => it.section).filter(Boolean)]
      .filter((n, i, all) => all.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === i),
    lowStock: lowStock(stock),
  };
}

const notReady = () => fail('not_ready', 'The inventory tables are not set up yet. Run: npx wrangler d1 execute tokus-bookings --remote --file=worker/schema.sql', 503);

export async function staffInventory(env) {
  const stock = await loadStock(env);
  return json(view(stock));
}

// Add (no id) or edit (with id) a stock item, and set which dishes use it
export async function saveItem(env, request) {
  if (!(await stockReady(env))) return notReady();
  const body = await readBody(request);
  if (!body) return fail('bad_request', 'Send the item as JSON.');
  const id = body.id == null || body.id === '' ? null : +body.id;
  if (id !== null && !Number.isInteger(id)) return fail('missing', 'No such stock item.', 404);
  const name = clean(body.name, 50);
  const unit = clean(body.unit, 16) || 'pcs';
  const qty = num(body.qty);
  const low = body.lowAt === '' || body.lowAt == null ? null : num(body.lowAt);
  if (!name) return fail('name', 'Give the item a name.');
  if (!(qty >= 0 && qty <= MAX_QTY)) return fail('qty', 'Stock must be a number, 0 or more.');
  if (low !== null && !(low >= 0 && low <= MAX_QTY)) return fail('lowAt', 'The warning level must be a number, 0 or more.');
  // Price: empty = only used in dishes, not sold on its own
  const price = body.price === '' || body.price == null ? null : num(body.price);
  if (price !== null && !(price > 0 && price <= 100000)) return fail('price', 'The price must be a number above 0, or empty to keep it off the order menu.');
  const section = clean(body.section, 24) || null;
  const veg = body.veg === true || body.veg === 'veg' ? 1 : body.veg === false || body.veg === 'nonveg' ? 0 : null;
  let uses = null;
  if (Array.isArray(body.uses)) {
    uses = new Map();
    for (const u of body.uses.slice(0, MENU.length)) {
      const per = num(u && u.per);
      if (!MENU_BY_ID[u && u.item]) continue;
      if (!(per > 0 && per <= 1000)) return fail('uses', `How much does one ${MENU_BY_ID[u.item].name} use? Give a number above 0.`);
      uses.set(u.item, round(per));
    }
  }
  await ensureMoves(env);
  await ensureSellCols(env);
  const money = price === null ? null : Math.round(price * 100) / 100;
  try {
    let invId = id;
    if (id === null) {
      const row = await env.DB.prepare('INSERT INTO inventory (name, unit, qty, low_at, price, section, veg) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
        .bind(name, unit, round(qty), low === null ? null : round(low), money, section, veg).first();
      invId = row.id;
      if (qty > 0) await env.DB.prepare('INSERT INTO stock_moves (inv_id, day, kind, qty) VALUES (?, ?, ?, ?)').bind(invId, nowLocal().date, 'new', round(qty)).run();
    } else {
      const [, res] = await env.DB.batch([
        logMove(env, id, 'count', '?', round(qty)),
        env.DB.prepare("UPDATE inventory SET name = ?, unit = ?, qty = ?, low_at = ?, price = ?, section = ?, veg = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(name, unit, round(qty), low === null ? null : round(low), money, section, veg, id),
      ]);
      if (!res.meta.changes) return fail('missing', 'No such stock item. Refresh the page.', 404);
    }
    if (uses) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM menu_stock WHERE inv_id = ?').bind(invId),
        ...[...uses].map(([item, per]) => env.DB.prepare('INSERT INTO menu_stock (item_id, inv_id, per) VALUES (?, ?, ?)').bind(item, invId, per)),
      ]);
    }
    return json({ ok: true, id: invId }, id === null ? 201 : 200);
  } catch (e) {
    if (String(e).includes('UNIQUE')) return fail('name', `There is already a stock item called ${name}.`, 409);
    throw e;
  }
}

// Quick + / - from the list (received a delivery, or wasted one)
export async function adjustItem(env, request) {
  if (!(await stockReady(env))) return notReady();
  const body = await readBody(request);
  const delta = num(body && body.delta);
  if (!body || !Number.isInteger(+body.id)) return fail('missing', 'No such stock item.', 404);
  if (!(Math.abs(delta) > 0 && Math.abs(delta) <= MAX_QTY)) return fail('delta', 'Give a number to add or take away.');
  await ensureMoves(env);
  const [, res] = await env.DB.batch([
    logMove(env, +body.id, delta > 0 ? 'restock' : 'remove', 'MAX(0, ROUND(qty + ?, 3))', delta),
    env.DB.prepare("UPDATE inventory SET qty = MAX(0, ROUND(qty + ?, 3)), updated_at = datetime('now') WHERE id = ? RETURNING qty").bind(delta, +body.id),
  ]);
  const row = res.results[0];
  if (!row) return fail('missing', 'No such stock item. Refresh the page.', 404);
  return json({ ok: true, qty: row.qty });
}

export async function deleteItem(env, request) {
  if (!(await stockReady(env))) return notReady();
  const body = await readBody(request);
  if (!body || !Number.isInteger(+body.id)) return fail('missing', 'No such stock item.', 404);
  const [, res] = await env.DB.batch([
    env.DB.prepare('DELETE FROM menu_stock WHERE inv_id = ?').bind(+body.id),
    env.DB.prepare('DELETE FROM inventory WHERE id = ?').bind(+body.id),
  ]);
  return res.meta.changes ? json({ ok: true }) : fail('missing', 'No such stock item.', 404);
}

// One stock item per dish that has none yet, named after the dish, one per plate, all starting at the same count
export async function setupFromMenu(env, request) {
  if (!(await stockReady(env))) return notReady();
  const body = await readBody(request);
  const qty = num(body && body.qty);
  if (!(qty >= 0 && qty <= MAX_QTY)) return fail('qty', 'Give a starting stock, 0 or more.');
  const stock = await loadStock(env);
  const linked = new Set(stock.links.map((l) => l.item_id));
  const todo = MENU.filter((m) => !linked.has(m.id));
  if (!todo.length) return json({ ok: true, added: 0 });
  await ensureMoves(env);
  const day = nowLocal().date;
  await env.DB.batch(todo.flatMap((m) => [
    env.DB.prepare('INSERT OR IGNORE INTO inventory (name, unit, qty) VALUES (?, ?, ?)').bind(m.name, m.cat === 'addons' ? 'portions' : 'packets', round(qty)),
    env.DB.prepare(`INSERT INTO stock_moves (inv_id, day, kind, qty) SELECT id, ?, 'new', qty FROM inventory WHERE name = ? AND qty > 0
      AND NOT EXISTS (SELECT 1 FROM stock_moves WHERE inv_id = inventory.id)`).bind(day, m.name),
    env.DB.prepare('INSERT OR IGNORE INTO menu_stock (item_id, inv_id, per) SELECT ?, id, 1 FROM inventory WHERE name = ?').bind(m.id, m.name),
  ]));
  return json({ ok: true, added: todo.length });
}
