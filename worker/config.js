// Booking rules. Change these and redeploy; nothing else needs touching.
export const CONFIG = {
  firstSlot: '12:00',      // first table time (24h, Gwalior time)
  lastSlot: '22:00',       // last table time
  slotMinutes: 60,         // one booking holds its seats for this long
  seatsPerSlot: 20,        // seats that can be booked online in each slot
  maxGroup: 8,             // bigger groups are sent to WhatsApp / phone
  daysAhead: 30,           // how far ahead guests can book
  leadMinutes: 60,         // earliest booking is this long from now
  closedWeekdays: [],      // 0 = Sunday ... 6 = Saturday
  maxActivePerPhone: 3,    // upcoming bookings one phone number can hold

  // Table ordering
  tables: 12,              // tables numbered 1 to this; each gets a QR code to /order/?table=N&k=KEY (print from /staff/qr.html)
  maxPerItem: 20,          // most of one dish in a single order
  maxItemsPerOrder: 40,    // most dishes in a single order
  gstPercent: 5,           // added on top of the bill total (menu prices are before GST)

  // Inventory
  lowStockAt: 5,           // staff page warns when a stock item is at or below this (each item can set its own)
};

export const TZ_OFFSET_MIN = 330; // India Standard Time, UTC+5:30, no DST

export function slotTimes() {
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
  const out = [];
  for (let m = toMin(CONFIG.firstSlot); m <= toMin(CONFIG.lastSlot); m += CONFIG.slotMinutes) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return out;
}

export function slotLabel(t) {
  const h = +t.slice(0, 2), m = t.slice(3);
  return `${h % 12 || 12}:${m} ${h < 12 ? 'am' : 'pm'}`;
}

// Current date (YYYY-MM-DD) and minutes since midnight in Gwalior
export function nowLocal() {
  const d = new Date(Date.now() + TZ_OFFSET_MIN * 60000);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function addDays(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
