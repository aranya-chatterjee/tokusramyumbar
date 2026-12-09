// Toku's booking API. Static files are served from the repo root; only /api/* reaches this code.
import { CONFIG, slotTimes, slotLabel, nowLocal, addDays } from './config.js';
import { notifyStaff, notifyOrder } from './notify.js';
import { json, fail, isDate, clean, newCode, readBody, overLimit } from './util.js';
import * as orders from './orders.js';
import * as reviews from './reviews.js';
import * as inventory from './inventory.js';
import * as reports from './reports.js';
import * as payments from './payments.js';

const ACTIVE = "status IN ('confirmed', 'arrived')";

const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3);

function normalisePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  if (d.startsWith('91') && d.length === 12 && !/^91[6-9]/.test(d)) return null; // Indian mobiles start with 6 to 9
  return d.length >= 11 && d.length <= 13 ? d : null;
}

// Why a date cannot be booked online, or null when it can
function dateProblem(date) {
  const today = nowLocal().date;
  if (!isDate(date)) return 'Pick a valid date.';
  if (date < today) return 'That date has passed.';
  if (date > addDays(today, CONFIG.daysAhead)) return `You can book up to ${CONFIG.daysAhead} days ahead.`;
  if (CONFIG.closedWeekdays.includes(new Date(date + 'T00:00:00Z').getUTCDay())) return 'We are closed that day.';
  return null;
}

async function seatsTaken(env, date) {
  const { results } = await env.DB.prepare(
    `SELECT slot, SUM(guests) AS taken FROM bookings WHERE date = ? AND ${ACTIVE} GROUP BY slot`
  ).bind(date).all();
  return Object.fromEntries(results.map((r) => [r.slot, r.taken]));
}

async function getSlots(env, url) {
  const date = url.searchParams.get('date');
  const problem = dateProblem(date);
  const base = { date, maxGroup: CONFIG.maxGroup, seatsPerSlot: CONFIG.seatsPerSlot };
  if (problem) return json({ ...base, closed: problem, slots: [] });
  const taken = await seatsTaken(env, date);
  const now = nowLocal();
  const slots = slotTimes().map((t) => {
    const left = Math.max(0, CONFIG.seatsPerSlot - (taken[t] || 0));
    const tooSoon = date === now.date && toMin(t) < now.minutes + CONFIG.leadMinutes;
    return { time: t, label: slotLabel(t), left, open: !tooSoon && left > 0 };
  });
  return json({ ...base, slots });
}

// Inserts only if the slot still has room, in one statement, so two guests can't take the last seats at once.
// Web bookings also check, in the same statement, that the phone has no booking at this time and is under its limit.
async function insertBooking(env, b, enforceCapacity, today = null) {
  const cap = enforceCapacity ? CONFIG.seatsPerSlot : 1e9;
  const guestRules = today ? `
           AND NOT EXISTS (SELECT 1 FROM bookings WHERE phone = ?3 AND date = ?4 AND slot = ?5 AND status = 'confirmed')
           AND (SELECT COUNT(*) FROM bookings WHERE phone = ?3 AND date >= ?10 AND status = 'confirmed') < ?11` : '';
  for (let attempt = 0; attempt < 3; attempt++) {
    b.code = newCode('TK-');
    try {
      const res = await env.DB.prepare(
        `INSERT INTO bookings (code, name, phone, date, slot, guests, note, source)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
         WHERE (SELECT COALESCE(SUM(guests), 0) FROM bookings WHERE date = ?4 AND slot = ?5 AND ${ACTIVE}) + ?6 <= ?9${guestRules}`
      ).bind(b.code, b.name, b.phone, b.date, b.slot, b.guests, b.note, b.source, cap, ...(today ? [today, CONFIG.maxActivePerPhone] : [])).run();
      return res.meta.changes === 1;
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e; // code clash: try another code
    }
  }
  throw new Error('could not make a booking code');
}

function readBooking(body, { staff }) {
  if (!body) return { error: fail('bad_request', 'Send the booking as JSON.') };
  const b = {
    name: clean(body.name, 60),
    phone: normalisePhone(body.phone),
    date: String(body.date || ''),
    slot: String(body.time || ''),
    guests: parseInt(body.guests, 10),
    note: clean(body.note, 200),
    source: staff ? 'staff' : 'web',
  };
  if (!b.name) return { error: fail('name', 'Please tell us your name.') };
  if (!b.phone) return { error: fail('phone', 'Please give a 10 digit mobile number.') };
  if (!staff) {
    const problem = dateProblem(b.date);
    if (problem) return { error: fail('date', problem) };
  } else if (!isDate(b.date)) return { error: fail('date', 'Pick a valid date.') };
  if (!slotTimes().includes(b.slot)) return { error: fail('time', 'Pick one of the listed times.') };
  if (!(b.guests >= 1) || (!staff && b.guests > CONFIG.maxGroup) || b.guests > 60) {
    return { error: fail('guests', `Online bookings are for up to ${CONFIG.maxGroup} guests. Message us on WhatsApp for bigger groups.`) };
  }
  return { b };
}

async function createBooking(env, request, ctx) {
  if (await overLimit(env.BOOK_LIMIT, request, 'book')) return fail('busy', 'Too many tries. Please wait a minute and try again.', 429);
  const body = await readBody(request);
  if (body && body.website) return json({ ok: true, code: 'TK-THANKS' }); // honeypot field filled in: a bot
  const { b, error } = readBooking(body, { staff: false });
  if (error) return error;

  const now = nowLocal();
  if (b.date === now.date && toMin(b.slot) < now.minutes + CONFIG.leadMinutes) {
    return fail('time', 'That time is too soon to book online. Please call us.');
  }
  if (!(await insertBooking(env, b, true, now.date))) {
    // Work out which rule stopped it
    const same = await env.DB.prepare(
      `SELECT code FROM bookings WHERE phone = ? AND date = ? AND slot = ? AND status = 'confirmed' LIMIT 1`
    ).bind(b.phone, b.date, b.slot).first();
    if (same) { // the same guest pressed Book twice: hand back the booking they already have
      return json({ ok: true, code: same.code, name: b.name, date: b.date, time: b.slot, label: slotLabel(b.slot), guests: b.guests, repeat: true });
    }
    const { n } = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM bookings WHERE phone = ? AND date >= ? AND status = 'confirmed'`
    ).bind(b.phone, now.date).first();
    if (n >= CONFIG.maxActivePerPhone) {
      return fail('limit', 'This number already has several upcoming bookings. Please call us to add more.', 429);
    }
    const left = Math.max(0, CONFIG.seatsPerSlot - ((await seatsTaken(env, b.date))[b.slot] || 0));
    return fail('full', left ? `Only ${left} ${left === 1 ? 'seat is' : 'seats are'} left at ${slotLabel(b.slot)}.` : `${slotLabel(b.slot)} is fully booked. Try another time.`, 409, { left });
  }
  ctx.waitUntil(notifyStaff(env, b));
  return json({ ok: true, code: b.code, name: b.name, date: b.date, time: b.slot, label: slotLabel(b.slot), guests: b.guests }, 201);
}

// ---- staff ----

function staffAllowed(env, request) {
  const pin = env.STAFF_PIN;
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!pin || given.length !== pin.length) return false;
  let diff = 0;
  for (let i = 0; i < pin.length; i++) diff |= pin.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function staffList(env, url) {
  const date = url.searchParams.get('date') || nowLocal().date;
  if (!isDate(date)) return fail('date', 'Pick a valid date.');
  const { results } = await env.DB.prepare(
    `SELECT id, code, name, phone, date, slot, guests, note, source, status, created_at
     FROM bookings WHERE date = ? ORDER BY slot, created_at`
  ).bind(date).all();
  const taken = await seatsTaken(env, date);
  const slots = slotTimes().map((t) => ({ time: t, label: slotLabel(t), taken: taken[t] || 0, seats: CONFIG.seatsPerSlot }));
  return json({ ok: true, date, slots, bookings: results.map((r) => ({ ...r, label: slotLabel(r.slot) })) });
}

async function staffSetStatus(env, request) {
  const body = await readBody(request);
  const status = body && body.status;
  if (!['confirmed', 'arrived', 'no_show', 'cancelled'].includes(status)) return fail('status', 'Unknown status.');
  if (!Number.isInteger(+body.id)) return fail('missing', 'No such booking.', 404);
  const bk = await env.DB.prepare('SELECT date, slot, guests, status FROM bookings WHERE id = ?').bind(+body.id).first();
  if (!bk) return fail('missing', 'No such booking.', 404);
  // Bringing back a cancelled or no-show booking takes seats again: warn if the slot would go over
  const active = (s) => s === 'confirmed' || s === 'arrived';
  if (active(status) && !active(bk.status) && !body.force) {
    const taken = (await seatsTaken(env, bk.date))[bk.slot] || 0;
    if (taken + bk.guests > CONFIG.seatsPerSlot) {
      return fail('full', `${slotLabel(bk.slot)} would have ${taken + bk.guests} of ${CONFIG.seatsPerSlot} seats taken.`, 409);
    }
  }
  await env.DB.prepare('UPDATE bookings SET status = ? WHERE id = ?').bind(status, +body.id).run();
  return json({ ok: true });
}

async function staffAdd(env, request) {
  const body = await readBody(request);
  const { b, error } = readBooking(body, { staff: true });
  if (error) return error;
  const ok = await insertBooking(env, b, !body.force);
  if (!ok) return fail('full', `${slotLabel(b.slot)} would go over ${CONFIG.seatsPerSlot} seats. Tick "Allow over capacity" to add it anyway.`, 409);
  return json({ ok: true, code: b.code }, 201);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname.replace(/\/+$/, '')}`;
    try {
      switch (route) {
        case 'GET /api/slots': return await getSlots(env, url);
        case 'POST /api/book': return await createBooking(env, request, ctx);
        case 'GET /api/menu': return await orders.getMenu(env);
        case 'POST /api/order': {
          if (await overLimit(env.ORDER_LIMIT, request, 'order')) return fail('busy', 'Too many orders from this connection. Please ask a staff member.', 429);
          const res = await orders.placeOrder(env, request);
          if (res.order) ctx.waitUntil(notifyOrder(env, res.order));
          return res.response;
        }
        case 'GET /api/order': return await orders.orderStatus(env, url);
        case 'GET /api/table': return await orders.checkTable(env, url);
        case 'GET /api/reviews': return await reviews.getWall(env);
        case 'POST /api/reviews': {
          if (await overLimit(env.REVIEW_LIMIT, request, 'review')) return fail('busy', 'Too many notes at once. Wait a minute and try again.', 429);
          return await reviews.addReview(env, request);
        }
      }
      if (url.pathname.startsWith('/api/staff/')) {
        // Every staff call counts, right PIN or wrong, so nobody can try PINs faster than this
        if (await overLimit(env.STAFF_LIMIT, request, 'staff')) return fail('busy', 'Too many tries. Wait a minute.', 429);
        if (!staffAllowed(env, request)) return fail('pin', 'Wrong staff PIN.', 401);
        switch (route) {
          case 'GET /api/staff/bookings': return await staffList(env, url);
          case 'POST /api/staff/status': return await staffSetStatus(env, request);
          case 'POST /api/staff/add': return await staffAdd(env, request);
          case 'GET /api/staff/orders': return await orders.staffOrders(env, url);
          // A guest who can't scan the QR tells staff their order, and staff type it in here
          case 'POST /api/staff/order': return (await orders.placeOrder(env, request, { staff: true })).response;
          case 'POST /api/staff/order-status': return await orders.setOrderStatus(env, request);
          case 'POST /api/staff/pay': return await payments.pay(env, request);
          case 'POST /api/staff/sold-out': return await orders.setSoldOut(env, request);
          case 'GET /api/staff/table-links': return await orders.tableLinks(env);
          case 'GET /api/staff/reviews': return await reviews.staffReviews(env, url);
          case 'POST /api/staff/review-status': return await reviews.setReviewStatus(env, request);
          case 'GET /api/staff/inventory': return await inventory.staffInventory(env);
          case 'POST /api/staff/inventory': return await inventory.saveItem(env, request);
          case 'POST /api/staff/inventory-adjust': return await inventory.adjustItem(env, request);
          case 'POST /api/staff/inventory-delete': return await inventory.deleteItem(env, request);
          case 'GET /api/staff/stock-report': return await inventory.stockReport(env, url);
          case 'POST /api/staff/inventory-setup': return await inventory.setupFromMenu(env, request);
          case 'GET /api/staff/report': return await reports.report(env, url);
          case 'GET /api/staff/report-csv': return await reports.reportCsv(env, url);
          case 'POST /api/staff/dish-cost': return await reports.setDishCost(env, request);
        }
      }
      if (url.pathname.startsWith('/api/')) return fail('not_found', 'Not found.', 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e);
      return fail('server', 'Something went wrong on our side. Please message us on WhatsApp.', 500);
    }
  },
};
