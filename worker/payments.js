// Paying a bill: staff pick how it was paid (cash, UPI, card, or a split of these) when they mark orders paid.
// One bill can cover several orders (a whole table). The bill is rounded to the nearest rupee, as on a printed bill.
// The tables and the orders.bill_id column are made by the worker the first time, so no schema step is needed.
import { CONFIG, nowLocal } from './config.js';
import { json, fail, newCode, readBody } from './util.js';

export const METHODS = ['cash', 'upi', 'card'];
const OPEN = ['new', 'preparing', 'served'];
const r2 = (n) => Math.round(n * 100) / 100;

let made = false;
export async function ensurePay(env) {
  if (made) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bills (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, day TEXT NOT NULL,
      table_no TEXT NOT NULL, items REAL NOT NULL, gst REAL NOT NULL, round_off REAL NOT NULL DEFAULT 0, total REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'paid', created_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS bills_by_day ON bills (day, status)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS bill_payments (bill_id INTEGER NOT NULL, method TEXT NOT NULL, amount REAL NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS bill_payments_by_bill ON bill_payments (bill_id)'),
  ]);
  const { results } = await env.DB.prepare('PRAGMA table_info(orders)').all();
  if (!results.some((c) => c.name === 'bill_id')) {
    try { await env.DB.prepare('ALTER TABLE orders ADD COLUMN bill_id INTEGER').run(); }
    catch (e) { if (!String(e).includes('duplicate column')) throw e; } // another request added it first
  }
  made = true;
}

// What a bill comes to: items + GST, then rounded to the nearest rupee
export function billFor(items) {
  const gst = r2((items * CONFIG.gstPercent) / 100);
  const exact = r2(items + gst);
  const total = Math.round(exact);
  return { items, gst, roundOff: r2(total - exact), total };
}

// POST /api/staff/pay { ids: [orderId...], payments: [{ method, amount }] }
// With one payment the amount can be left out: it pays the whole bill.
export async function pay(env, request) {
  const body = await readBody(request);
  const ids = [...new Set((Array.isArray(body && body.ids) ? body.ids : []).map(Number))].filter(Number.isInteger);
  if (!ids.length || ids.length > 40) return fail('orders', 'Pick the orders to pay.');
  const given = Array.isArray(body.payments) ? body.payments : [];
  if (!given.length || given.length > 3 || given.some((p) => !p || !METHODS.includes(p.method))) return fail('method', 'Pick Cash, UPI or Card.');
  await ensurePay(env);

  const marks = ids.map(() => '?').join(',');
  const { results: orders } = await env.DB.prepare(`SELECT id, table_no, status, total FROM orders WHERE id IN (${marks})`).bind(...ids).all();
  if (orders.length !== ids.length) return fail('missing', 'One of these orders no longer exists. Refresh and try again.', 404);
  const done = orders.find((o) => !OPEN.includes(o.status));
  if (done) return fail('status', `An order in this bill is already ${done.status}. Refresh to see the latest.`, 409);
  const tables = [...new Set(orders.map((o) => o.table_no))];
  if (tables.length > 1) return fail('orders', 'One bill is for one table. Pay each table on its own.');

  const bill = billFor(orders.reduce((s, o) => s + o.total, 0));
  // Merge repeats (two cash lines become one) and check the amounts add up to the bill
  const byMethod = new Map();
  for (const p of given) {
    const amount = given.length === 1 && (p.amount === '' || p.amount == null) ? bill.total : r2(Number(p.amount));
    if (!(amount > 0) || amount > 1e7) return fail('amount', 'Each amount must be more than zero.');
    byMethod.set(p.method, r2((byMethod.get(p.method) || 0) + amount));
  }
  const paid = r2([...byMethod.values()].reduce((s, a) => s + a, 0));
  if (Math.abs(paid - bill.total) > 0.005) {
    return fail('amount', `The amounts add up to ₹${paid}, but the bill is ₹${bill.total}.`, 400, { bill });
  }

  const day = nowLocal().date;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newCode('BL-', 6);
    try {
      // One transaction. The bill is only written if every order is still open at that moment,
      // and the rest only runs if the bill was written, so two phones can't take the same payment twice.
      const [saved] = await env.DB.batch([
        env.DB.prepare(`INSERT INTO bills (code, day, table_no, items, gst, round_off, total) SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM orders WHERE id IN (${marks}) AND status IN ('new', 'preparing', 'served')) = ?`)
          .bind(code, day, tables[0], bill.items, bill.gst, bill.roundOff, bill.total, ...ids, ids.length),
        ...[...byMethod].map(([method, amount]) => env.DB.prepare(
          'INSERT INTO bill_payments (bill_id, method, amount) SELECT id, ?, ? FROM bills WHERE code = ?'
        ).bind(method, amount, code)),
        env.DB.prepare(`UPDATE orders SET status = 'paid', bill_id = (SELECT id FROM bills WHERE code = ?), updated_at = datetime('now')
          WHERE id IN (${marks}) AND EXISTS (SELECT 1 FROM bills WHERE code = ?)`).bind(code, ...ids, code),
      ]);
      if (!saved.meta.changes) return fail('status', 'Someone changed one of these orders just now. Refresh and try again.', 409);
      return json({ ok: true, code, ...bill, payments: [...byMethod].map(([method, amount]) => ({ method, amount })) });
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e;
    }
  }
  throw new Error('could not make a bill code');
}

// Reopening a paid order undoes its whole bill: the bill is voided and every order on it goes back to Served,
// so the payment isn't counted and the table can be paid again.
export async function reopenBill(env, orderId) {
  await ensurePay(env);
  const o = await env.DB.prepare("SELECT bill_id FROM orders WHERE id = ? AND status = 'paid'").bind(orderId).first();
  if (!o || !o.bill_id) return null; // not paid through a bill: the normal status change handles it
  const [, res] = await env.DB.batch([
    env.DB.prepare("UPDATE bills SET status = 'void' WHERE id = ?").bind(o.bill_id),
    env.DB.prepare("UPDATE orders SET status = 'served', bill_id = NULL, updated_at = datetime('now') WHERE bill_id = ? AND status = 'paid'").bind(o.bill_id),
  ]);
  return json({ ok: true, reopened: res.meta.changes });
}

// The bills behind the day's paid orders, with how each was paid, for the staff Orders tab
export async function billsForDay(env, day) {
  await ensurePay(env);
  // A bill's day is the day it was paid; its orders are on the day they were placed, almost always the same day
  const { results } = await env.DB.prepare(
    `SELECT b.id, b.code, b.day, b.table_no, b.items, b.gst, b.round_off, b.total, b.created_at,
       (SELECT json_group_array(json_object('method', method, 'amount', amount)) FROM bill_payments WHERE bill_id = b.id) AS payments
     FROM bills b WHERE b.status = 'paid' AND (b.day = ?1 OR b.id IN (SELECT bill_id FROM orders WHERE day = ?1 AND bill_id IS NOT NULL)) ORDER BY b.id`
  ).bind(day).all();
  return results.map((b) => ({ ...b, payments: JSON.parse(b.payments || '[]') }));
}
