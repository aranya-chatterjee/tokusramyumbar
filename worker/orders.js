// Table ordering: guests order from /order/?table=N, staff follow orders on /staff/
import { CONFIG, nowLocal } from './config.js';
import { json, fail, isDate, clean, newCode, readBody } from './util.js';
import { ensurePay, billsForDay, reopenBill } from './payments.js';
import { loadStock, stockOutIds, stockProblem, needsFor, orderStockStatements, statusStockStatements, lowStock, ENOUGH_STOCK, stockReady, fullMenu } from './inventory.js';

const STATUSES = ['new', 'preparing', 'served', 'paid', 'cancelled'];
const tableNames = () => Array.from({ length: CONFIG.tables }, (_, i) => String(i + 1));
// Staff can also take an order for someone who isn't at a table (packed to go)
export const TAKEAWAY = 'takeaway';

// Where an order can move next. Each step back is there so staff can undo a mis-tap.
const NEXT = {
  new: ['preparing', 'cancelled', 'paid'],
  preparing: ['served', 'cancelled', 'new', 'paid'],
  served: ['paid', 'cancelled', 'preparing'],
  paid: ['served'],
  cancelled: ['served', 'new'],
};

// Each table's QR link carries a key signed with a secret, so a guest can't order for another table
// by changing ?table= in the link. The secret is TABLE_SECRET when that is set; otherwise the worker
// makes a random one once and keeps it in D1 (settings table), so this works with no setup.
// Changing or deleting the secret means every printed QR card has to be printed again.
let savedSecret = '';
async function tableSecret(env) {
  if (env.TABLE_SECRET) return env.TABLE_SECRET;
  if (savedSecret) return savedSecret;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('table_secret', ?)").bind(fresh).run();
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'table_secret'").first();
  savedSecret = row.value;
  return savedSecret;
}

export async function tableKey(env, table) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(await tableSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('table:' + table)));
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return [...sig.slice(0, 12)].map((x) => abc[x % abc.length]).join('');
}

// Same length check plus a compare that doesn't stop at the first wrong letter
function sameKey(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// True when the table number is real and the key is the one printed on that table's QR card
async function validTable(env, table, key) {
  return tableNames().includes(table) && sameKey(key, await tableKey(env, table));
}

export async function tableLinks(env) {
  const tables = await Promise.all(tableNames().map(async (t) => ({
    table: t, path: `/order/?table=${t}&k=${await tableKey(env, t)}`,
  })));
  return json({ ok: true, keyed: true, tables });
}

// The order page asks this when it opens, to show the guest which table they're ordering from
export async function checkTable(env, url) {
  const table = String(url.searchParams.get('table') || '').trim();
  if (!(await validTable(env, table, url.searchParams.get('k')))) {
    return fail('table_key', 'Please scan the QR code on your table to order.', 403);
  }
  return json({ ok: true, table });
}

async function soldOutIds(env) {
  const { results } = await env.DB.prepare('SELECT item_id FROM sold_out').all();
  return new Set(results.map((r) => r.item_id));
}

// Sold out = switched off by staff on the Menu tab, or out of stock on the Inventory tab
async function unavailable(env) {
  const [off, stock] = await Promise.all([soldOutIds(env), loadStock(env)]);
  return { off, stock, out: stockOutIds(stock), menu: fullMenu(stock) };
}

export async function getMenu(env) {
  const { off, out, menu } = await unavailable(env);
  return json({
    ok: true,
    tables: CONFIG.tables,
    gstPercent: CONFIG.gstPercent,
    categories: menu.categories,
    items: menu.items.map((m) => ({ ...m, soldOut: off.has(m.id) || out.has(m.id) })),
  });
}

// Checks the basket against the menu and works out prices on the server, so a guest can't change them
// staff = true when a signed-in staff member typed the order in for a guest (no QR key needed, takeaway allowed)
async function readOrder(env, body, staff = false) {
  if (!body) return { error: fail('bad_request', 'Send the order as JSON.') };
  const table = String(body.table ?? '').trim();
  if (staff) {
    if (table !== TAKEAWAY && !tableNames().includes(table)) return { error: fail('table', 'Pick a table or Takeaway.') };
  } else if (!(await validTable(env, table, body.key))) {
    return { error: fail('table_key', 'Please scan the QR code on your table to order. If it still does not work, ask a staff member.', 403) };
  }
  const { off, stock, menu } = await unavailable(env);
  const MENU_BY_ID = menu.byId;
  const qty = new Map();
  for (const line of Array.isArray(body.items) ? body.items : []) {
    const item = MENU_BY_ID[line && line.id];
    const n = parseInt(line && line.qty, 10);
    if (!item || !(n >= 1)) continue;
    qty.set(item.id, Math.min(CONFIG.maxPerItem, (qty.get(item.id) || 0) + n));
  }
  if (!qty.size) return { error: fail('items', 'Add at least one dish to your order.') };
  const gone = [...qty.keys()].filter((id) => off.has(id));
  if (gone.length) {
    const names = gone.map((id) => MENU_BY_ID[id].name).join(', ');
    return { error: fail('sold_out', `Sorry, ${names} just sold out. We took it out of your order, so check it and send again.`, 409, { soldOut: gone }) };
  }
  const lines = [...qty].map(([id, n]) => ({ id, name: MENU_BY_ID[id].name, price: MENU_BY_ID[id].price, qty: n }));
  if (lines.reduce((s, l) => s + l.qty, 0) > CONFIG.maxItemsPerOrder) {
    return { error: fail('items', staff
      ? `One order can have up to ${CONFIG.maxItemsPerOrder} dishes. Split it into two orders.`
      : `That is a big order. Please ask a staff member to take orders over ${CONFIG.maxItemsPerOrder} dishes.`) };
  }
  const short = stockProblem(stock, lines);
  if (short) return { error: short };
  return {
    stock,
    need: needsFor(stock, lines),
    order: {
      table,
      name: clean(body.name, 40),
      note: clean(body.note, 200),
      source: staff ? 'staff' : 'qr',
      lines,
      total: lines.reduce((s, l) => s + l.price * l.qty, 0),
    },
  };
}

// Returns { response, order }; order is set when one was saved, so the caller can alert staff
// staff = true for /api/staff/order, which only runs after the staff PIN was checked
export async function placeOrder(env, request, { staff = false } = {}) {
  const body = await readBody(request);
  if (!staff && body && body.website) return { response: json({ ok: true, code: 'OD-THANKS' }) }; // honeypot: a bot
  const { order, error, stock, need } = await readOrder(env, body, staff);
  if (error) return { response: error };
  const takesStock = stock.ready && Object.keys(need).length > 0;
  const day = nowLocal().date;
  for (let attempt = 0; attempt < 3; attempt++) {
    order.code = newCode('OD-', 6);
    try {
      // One batch runs as one transaction: the order and its dishes are saved together or not at all
      // When the order uses stock, the order row is only written if the stock still covers it at that moment,
      // and everything after it (dishes, stock taken) only runs if the order row exists.
      const insert = takesStock
        ? env.DB.prepare(`INSERT INTO orders (code, day, table_no, name, note, source, total) SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${ENOUGH_STOCK}`)
          .bind(JSON.stringify(need), order.code, day, order.table, order.name, order.note, order.source, order.total)
        : env.DB.prepare('INSERT INTO orders (code, day, table_no, name, note, source, total) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(order.code, day, order.table, order.name, order.note, order.source, order.total);
      const [saved] = await env.DB.batch([
        insert,
        ...order.lines.map((l) => env.DB.prepare(
          'INSERT INTO order_items (order_id, item_id, name, price, qty) SELECT id, ?, ?, ?, ? FROM orders WHERE code = ?'
        ).bind(l.id, l.name, l.price, l.qty, order.code)),
        ...(takesStock ? orderStockStatements(env, order.code, need) : []),
      ]);
      if (!saved.meta.changes) {
        // Someone else's order took the last of something between our check and the save
        const again = stockProblem(await loadStock(env), order.lines);
        return { response: again || fail('short', 'Sorry, something in your order just ran out. Refresh the menu and send again.', 409) };
      }
      return { order, response: json({ ok: true, code: order.code, table: order.table, total: order.total, items: order.lines }, 201) };
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e;
    }
  }
  throw new Error('could not make an order code');
}

// D1 allows at most 100 bound values in one query, so a busy day's orders are fetched in chunks
async function itemsFor(env, ids) {
  const by = {};
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT order_id, item_id, name, price, qty FROM order_items WHERE order_id IN (${chunk.map(() => '?').join(',')})`
    ).bind(...chunk).all();
    results.forEach((r) => (by[r.order_id] ||= []).push({ id: r.item_id, name: r.name, price: r.price, qty: r.qty }));
  }
  return by;
}

// Guests check on their own order with the code they were given
export async function orderStatus(env, url) {
  const code = String(url.searchParams.get('code') || '').toUpperCase();
  const o = await env.DB.prepare('SELECT id, code, table_no, status, total, created_at FROM orders WHERE code = ?').bind(code).first();
  if (!o) return fail('missing', 'No order with that code.', 404);
  const items = (await itemsFor(env, [o.id]))[o.id] || [];
  return json({ ok: true, code: o.code, table: o.table_no, status: o.status, total: o.total, gstPercent: CONFIG.gstPercent, items });
}

export async function staffOrders(env, url) {
  const day = url.searchParams.get('date') || nowLocal().date;
  if (!isDate(day)) return fail('date', 'Pick a valid date.');
  await ensurePay(env);
  const { results } = await env.DB.prepare(
    'SELECT id, code, table_no, name, note, source, status, total, bill_id, created_at, updated_at FROM orders WHERE day = ? ORDER BY id'
  ).bind(day).all();
  const items = await itemsFor(env, results.map((r) => r.id));
  const { off, stock, out, menu } = await unavailable(env);
  return json({
    ok: true,
    date: day,
    orders: results.map((r) => ({ ...r, items: items[r.id] || [] })),
    bills: await billsForDay(env, day), // bills paid today, with cash / UPI / card
    menu: menu.items.map((m) => ({ id: m.id, cat: m.cat, name: m.name, price: m.price, fromStock: !!m.fromStock, soldOut: off.has(m.id), stockOut: out.has(m.id) })),
    lowStock: lowStock(stock),
    categories: menu.categories,
    tables: tableNames(),
    gstPercent: CONFIG.gstPercent,
  });
}

export async function setOrderStatus(env, request) {
  const body = await readBody(request);
  if (!body || !STATUSES.includes(body.status)) return fail('status', 'Unknown status.');
  if (!Number.isInteger(+body.id)) return fail('missing', 'No such order.', 404);
  // Reopening a paid order that was paid through a bill reopens that whole bill (and drops its payment)
  if (body.status === 'served') {
    const undone = await reopenBill(env, +body.id);
    if (undone) return undone;
  }
  const from = Object.keys(NEXT).filter((s) => NEXT[s].includes(body.status));
  const update = env.DB.prepare(
    `UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`
  ).bind(body.status, +body.id, ...from);
  // A cancel puts the order's stock back; reopening a cancelled order takes it again. Same transaction as the status change.
  const [res] = await env.DB.batch([update, ...((await stockReady(env)) ? statusStockStatements(env, +body.id) : [])]);
  if (res.meta.changes) return json({ ok: true });
  const o = await env.DB.prepare('SELECT status FROM orders WHERE id = ?').bind(+body.id).first();
  return o ? fail('status', `This order is already ${o.status}. Refresh to see the latest.`, 409) : fail('missing', 'No such order.', 404);
}

export async function setSoldOut(env, request) {
  const body = await readBody(request);
  if (!body || !fullMenu(await loadStock(env)).byId[body.id]) return fail('item', 'Unknown dish.');
  await env.DB.prepare(body.soldOut ? 'INSERT OR IGNORE INTO sold_out (item_id) VALUES (?)' : 'DELETE FROM sold_out WHERE item_id = ?').bind(body.id).run();
  return json({ ok: true });
}
