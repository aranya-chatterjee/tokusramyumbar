// Staff Reports tab: sales, dishes, busy hours, tables, bookings and an accountant CSV, worked out live from D1.
// Sales = paid orders only, at their menu prices (before GST); GST is added on top, as on the bills.
// Days are Gwalior days (IST): an order's day is set when it's placed, and its hour comes from created_at + 5:30.
import { CONFIG, nowLocal, addDays } from './config.js';
import { json, fail, isDate, readBody } from './util.js';
import { loadStock, fullMenu } from './inventory.js';
import { ensurePay, METHODS } from './payments.js';

const MAX_DAYS = 366;
const r2 = (n) => Math.round(n * 100) / 100;
const gstOn = (sales) => r2((sales * CONFIG.gstPercent) / 100);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000) + 1;

// Optional cost price per dish (what one plate costs to make), for the profit columns.
// The table is made by the worker the first time, so no schema step is needed.
let costsMade = false;
async function ensureCosts(env) {
  if (costsMade) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS dish_cost (item_id TEXT PRIMARY KEY, cost REAL NOT NULL)').run();
  costsMade = true;
}

function readRange(url) {
  const today = nowLocal().date;
  const to = url.searchParams.get('to') || today;
  const from = url.searchParams.get('from') || to;
  if (!isDate(from) || !isDate(to)) return { error: fail('date', 'Pick valid dates.') };
  if (from > to) return { error: fail('date', 'The start date is after the end date.') };
  if (daysBetween(from, to) > MAX_DAYS) return { error: fail('date', `Pick at most ${MAX_DAYS} days.`) };
  return { from, to };
}

// Pure: turns the grouped rows from D1 into the report. Kept separate so it can be tested without a database.
// orderRows: [{ day, hour, table_no, source, status, n, sales }]  (one row per group)
// dishRows:  [{ item_id, name, qty, sales }]                       (paid orders only)
// menu:      { categories, items } from fullMenu()
// payDayRows: [{ day, method, amount, bills }] from paid bills (by the day they were paid)
// billSum: { n, roundOff, total }; unrecorded: { n, sales } = paid orders with no bill (marked paid before payments were recorded)
export function summarise({ from, to, orderRows, dishRows, menu, costs = {}, bookingRows = [], reviews = null, prev = null, gstPercent = CONFIG.gstPercent,
  payDayRows = [], billSum = { n: 0, roundOff: 0, total: 0 }, unrecorded = { n: 0, sales: 0 } }) {
  const gst = (s) => r2((s * gstPercent) / 100);
  const paid = orderRows.filter((r) => r.status === 'paid');
  const sum = (rows, k) => rows.reduce((s, r) => s + (r[k] || 0), 0);

  const sales = sum(paid, 'sales');
  const orders = sum(paid, 'n');
  const cancelledRows = orderRows.filter((r) => r.status === 'cancelled');
  const openRows = orderRows.filter((r) => !['paid', 'cancelled'].includes(r.status));

  // Every day in the range, so quiet days show as zero rather than vanish
  const byDay = [];
  for (let d = from; d <= to; d = addDays(d, 1)) byDay.push({ day: d, sales: 0, orders: 0, cancelled: 0 });
  const dayIdx = Object.fromEntries(byDay.map((d, i) => [d.day, i]));
  orderRows.forEach((r) => {
    const d = byDay[dayIdx[r.day]];
    if (!d) return;
    if (r.status === 'paid') { d.sales += r.sales; d.orders += r.n; }
    if (r.status === 'cancelled') d.cancelled += r.n;
  });
  byDay.forEach((d) => { d.gst = gst(d.sales); d.gross = r2(d.sales + d.gst); METHODS.forEach((m) => { d[m] = 0; }); });
  payDayRows.forEach((r) => { const d = byDay[dayIdx[r.day]]; if (d && r.method in d) d[r.method] = r2(d[r.method] + r.amount); });

  // How the money came in: cash / UPI / card, from bills paid in the range
  const methods = METHODS.map((m) => {
    const rows = payDayRows.filter((r) => r.method === m);
    return { method: m, amount: r2(rows.reduce((t, r) => t + r.amount, 0)), bills: rows.reduce((t, r) => t + r.bills, 0) };
  });
  const payments = {
    methods,
    collected: r2(methods.reduce((t, m) => t + m.amount, 0)),
    bills: billSum.n, roundOff: r2(billSum.roundOff),
    unrecordedOrders: unrecorded.n, unrecordedGross: r2(unrecorded.sales + gst(unrecorded.sales)),
  };

  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0, orders: 0 }));
  paid.forEach((r) => { const h = byHour[r.hour]; if (h) { h.sales += r.sales; h.orders += r.n; } });

  // Weekdays: totals plus the average per open day (a day with at least one paid order)
  const NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const byWeekday = NAMES.map((name, i) => ({ weekday: i, name, sales: 0, orders: 0, days: 0 }));
  byDay.forEach((d) => {
    const w = byWeekday[new Date(d.day + 'T00:00:00Z').getUTCDay()];
    w.sales += d.sales; w.orders += d.orders; if (d.orders) w.days++;
  });
  byWeekday.forEach((w) => { w.avgSales = w.days ? r2(w.sales / w.days) : 0; });

  const group = (keyOf) => {
    const m = new Map();
    paid.forEach((r) => {
      const k = keyOf(r);
      const g = m.get(k) || { key: k, orders: 0, sales: 0 };
      g.orders += r.n; g.sales += r.sales; m.set(k, g);
    });
    return [...m.values()].sort((a, b) => b.sales - a.sales);
  };
  const byTable = group((r) => r.table_no).map((g) => ({ table: g.key, orders: g.orders, sales: g.sales }));
  const bySource = group((r) => (r.source === 'staff' ? 'staff' : 'qr')).map((g) => ({ source: g.key, orders: g.orders, sales: g.sales }));
  const byService = group((r) => (r.table_no === 'takeaway' ? 'takeaway' : 'dine-in')).map((g) => ({ service: g.key, orders: g.orders, sales: g.sales }));

  // Dishes: everything on today's menu (so ones that sold nothing show at the bottom) plus anything sold that has since left the menu
  const catName = Object.fromEntries(menu.categories.map((c) => [c.id, c.name]));
  const dishes = new Map(menu.items.map((m) => [m.id, { id: m.id, name: m.name, cat: m.cat, catName: catName[m.cat] || 'Other', price: m.price, qty: 0, sales: 0 }]));
  dishRows.forEach((r) => {
    const d = dishes.get(r.item_id) || { id: r.item_id, name: r.name, cat: 'other', catName: 'Off the menu', price: null, qty: 0, sales: 0 };
    d.qty += r.qty; d.sales += r.sales; dishes.set(r.item_id, d);
  });
  let costedSales = 0, costedCost = 0;
  const dishList = [...dishes.values()].map((d) => {
    const cost = costs[d.id];
    if (cost == null) return { ...d, cost: null, profit: null, margin: null };
    const spent = r2(cost * d.qty);
    costedSales += d.sales; costedCost += spent;
    return { ...d, cost, profit: r2(d.sales - spent), margin: d.sales ? Math.round(((d.sales - spent) / d.sales) * 1000) / 10 : null };
  }).sort((a, b) => b.qty - a.qty || b.sales - a.sales || a.name.localeCompare(b.name));

  const cats = new Map();
  dishList.forEach((d) => {
    const c = cats.get(d.catName) || { name: d.catName, qty: 0, sales: 0 };
    c.qty += d.qty; c.sales += d.sales; cats.set(d.catName, c);
  });
  const byCategory = [...cats.values()].sort((a, b) => b.sales - a.sales);

  const bk = Object.fromEntries(bookingRows.map((r) => [r.status, r]));
  const bCount = (s) => (bk[s] ? bk[s].n : 0);
  const bGuests = (s) => (bk[s] ? bk[s].guests : 0);
  const bookings = {
    total: sum(bookingRows, 'n'),
    guests: sum(bookingRows.filter((r) => r.status !== 'cancelled'), 'guests'),
    arrived: bCount('arrived'), arrivedGuests: bGuests('arrived'),
    noShow: bCount('no_show'), noShowGuests: bGuests('no_show'),
    cancelled: bCount('cancelled'),
    upcoming: bCount('confirmed'), // still "confirmed": not marked arrived or no-show yet
  };
  const settled = bookings.arrived + bookings.noShow;
  bookings.noShowRate = settled ? Math.round((bookings.noShow / settled) * 1000) / 10 : null;

  const items = sum(dishRows, 'qty');
  return {
    ok: true,
    from, to, days: byDay.length, gstPercent,
    summary: {
      sales, gst: gst(sales), gross: r2(sales + gst(sales)), orders, items,
      avgBill: orders ? r2((sales + gst(sales)) / orders) : 0,
      cancelled: sum(cancelledRows, 'n'), cancelledValue: sum(cancelledRows, 'sales'),
      open: sum(openRows, 'n'), openValue: sum(openRows, 'sales'),
      prevSales: prev ? prev.sales : null, prevOrders: prev ? prev.n : null,
      profit: costedCost ? r2(costedSales - costedCost) : null,
      profitCovers: sales ? Math.round((costedSales / sales) * 1000) / 10 : null, // % of sales that have a cost set
      margin: costedSales && costedCost ? Math.round(((costedSales - costedCost) / costedSales) * 1000) / 10 : null,
    },
    byDay, byHour, byWeekday, byTable, bySource, byService,
    dishes: dishList, byCategory,
    bookings,
    reviews,
    payments,
  };
}

const ORDER_GROUPS = `SELECT day, CAST(strftime('%H', created_at, '+330 minutes') AS INTEGER) AS hour, table_no, source, status,
  COUNT(*) AS n, SUM(total) AS sales FROM orders WHERE day BETWEEN ?1 AND ?2 GROUP BY day, hour, table_no, source, status`;
const DISH_GROUPS = `SELECT oi.item_id, MAX(oi.name) AS name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.price) AS sales
  FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.day BETWEEN ?1 AND ?2 AND o.status = 'paid' GROUP BY oi.item_id`;

export async function report(env, url) {
  const { from, to, error } = readRange(url);
  if (error) return error;
  await ensureCosts(env);
  await ensurePay(env);
  const len = daysBetween(from, to);
  const pFrom = addDays(from, -len), pTo = addDays(from, -1);
  const [o, d, b, p, c, pd, bs, un] = await env.DB.batch([
    env.DB.prepare(ORDER_GROUPS).bind(from, to),
    env.DB.prepare(DISH_GROUPS).bind(from, to),
    env.DB.prepare('SELECT status, COUNT(*) AS n, SUM(guests) AS guests FROM bookings WHERE date BETWEEN ? AND ? GROUP BY status').bind(from, to),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS sales FROM orders WHERE day BETWEEN ? AND ? AND status = 'paid'").bind(pFrom, pTo),
    env.DB.prepare('SELECT item_id, cost FROM dish_cost'),
    env.DB.prepare(`SELECT b.day, bp.method, SUM(bp.amount) AS amount, COUNT(DISTINCT b.id) AS bills FROM bill_payments bp JOIN bills b ON b.id = bp.bill_id
      WHERE b.day BETWEEN ? AND ? AND b.status = 'paid' GROUP BY b.day, bp.method`).bind(from, to),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(round_off), 0) AS roundOff, COALESCE(SUM(total), 0) AS total FROM bills WHERE day BETWEEN ? AND ? AND status = 'paid'").bind(from, to),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS sales FROM orders WHERE day BETWEEN ? AND ? AND status = 'paid' AND bill_id IS NULL").bind(from, to),
  ]);
  let reviews = null;
  try {
    reviews = await env.DB.prepare("SELECT COUNT(*) AS n, ROUND(AVG(stars), 2) AS avg FROM reviews WHERE day BETWEEN ? AND ? AND status != 'hidden'").bind(from, to).first();
  } catch { /* no reviews table yet */ }
  const menu = fullMenu(await loadStock(env));
  return json(summarise({
    from, to,
    orderRows: o.results, dishRows: d.results, bookingRows: b.results,
    prev: { ...p.results[0], from: pFrom, to: pTo },
    costs: Object.fromEntries(c.results.map((r) => [r.item_id, r.cost])),
    menu, reviews,
    payDayRows: pd.results, billSum: bs.results[0], unrecorded: un.results[0],
  }));
}

// ---- CSV for the accountant ----
const cell = (v) => {
  const s = v == null ? '' : String(v);
  // Quote anything with a comma, quote or line break; a leading = + - @ is prefixed so a spreadsheet won't run it as a formula
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? "'" + s : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const toCsv = (rows) => '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n'; // BOM so Excel reads ₹ and names right

const istTime = (sql) => new Date(Date.parse(sql.replace(' ', 'T') + 'Z') + 330 * 60000).toISOString().slice(11, 16);

export async function reportCsv(env, url) {
  const { from, to, error } = readRange(url);
  if (error) return error;
  const kind = url.searchParams.get('kind') || 'orders';
  let rows;
  if (kind === 'orders') {
    await ensurePay(env);
    const { results } = await env.DB.prepare(
      `SELECT o.code, o.day, o.created_at, o.table_no, o.source, o.status, o.name, o.total,
         (SELECT group_concat(qty || ' x ' || name, '; ') FROM order_items WHERE order_id = o.id) AS items,
         (SELECT code FROM bills WHERE id = o.bill_id) AS bill,
         (SELECT group_concat(upper(method) || ' ' || (CASE WHEN amount = CAST(amount AS INTEGER) THEN CAST(amount AS INTEGER) ELSE amount END), ' + ') FROM bill_payments WHERE bill_id = o.bill_id) AS paid_by
       FROM orders o WHERE o.day BETWEEN ? AND ? ORDER BY o.id`
    ).bind(from, to).all();
    rows = [['Date', 'Time (IST)', 'Order', 'Table', 'Taken by', 'Status', 'Guest', 'Items', 'Item total (Rs)', `GST ${CONFIG.gstPercent}% (Rs)`, 'Bill total (Rs)', 'Bill', 'Bill paid by (whole bill, rounded)']];
    results.forEach((r) => {
      const counted = r.status === 'paid';
      const g = counted ? gstOn(r.total) : 0;
      rows.push([r.day, istTime(r.created_at), r.code, r.table_no === 'takeaway' ? 'Takeaway' : r.table_no, r.source === 'staff' ? 'Staff' : 'QR', r.status,
        r.name, r.items || '', counted ? r.total : 0, g, counted ? r2(r.total + g) : 0, r.bill || '', counted ? (r.paid_by || 'not recorded') : '']);
    });
    rows.push([]);
    rows.push(['Only paid orders count in the money columns. Cancelled and unpaid orders are listed with 0.']);
  } else if (kind === 'days' || kind === 'dishes') {
    const res = await report(env, url);
    const data = await res.json();
    if (!data.ok) return res;
    if (kind === 'days') {
      rows = [['Date', 'Paid orders', 'Item total (Rs)', `GST ${CONFIG.gstPercent}% (Rs)`, 'Total with GST (Rs)', 'Cancelled orders', 'Cash in (Rs)', 'UPI in (Rs)', 'Card in (Rs)']];
      data.byDay.forEach((d) => rows.push([d.day, d.orders, d.sales, d.gst, d.gross, d.cancelled, d.cash, d.upi, d.card]));
      const s = data.summary, m = Object.fromEntries(data.payments.methods.map((x) => [x.method, x.amount]));
      rows.push(['Total', s.orders, s.sales, s.gst, s.gross, s.cancelled, m.cash, m.upi, m.card]);
      rows.push([]);
      rows.push(['Cash / UPI / Card are what came in on bills paid that day, rounded to the rupee.']);
    } else {
      rows = [['Dish', 'Section', 'Sold', 'Sales before GST (Rs)', 'Cost per plate (Rs)', 'Profit (Rs)', 'Margin %']];
      data.dishes.forEach((d) => rows.push([d.name, d.catName, d.qty, d.sales, d.cost ?? '', d.profit ?? '', d.margin ?? '']));
    }
  } else return fail('kind', 'Unknown export.');
  return new Response(toCsv(rows), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="tokus-${kind}-${from}-to-${to}.csv"`,
      'cache-control': 'no-store',
    },
  });
}

// Set or clear one dish's cost price. Empty cost clears it.
export async function setDishCost(env, request) {
  const body = await readBody(request);
  if (!body || !fullMenu(await loadStock(env)).byId[body.id]) return fail('item', 'Unknown dish.');
  await ensureCosts(env);
  if (body.cost === '' || body.cost == null) {
    await env.DB.prepare('DELETE FROM dish_cost WHERE item_id = ?').bind(body.id).run();
    return json({ ok: true, cost: null });
  }
  const cost = Number(body.cost);
  if (!(cost >= 0) || cost > 1e6) return fail('cost', 'Cost must be a number of rupees.');
  await env.DB.prepare('INSERT INTO dish_cost (item_id, cost) VALUES (?, ?) ON CONFLICT (item_id) DO UPDATE SET cost = excluded.cost').bind(body.id, r2(cost)).run();
  return json({ ok: true, cost: r2(cost) });
}
