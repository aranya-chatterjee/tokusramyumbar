-- Run once: npx wrangler d1 execute tokus-bookings --remote --file=worker/schema.sql
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  date TEXT NOT NULL,              -- YYYY-MM-DD, Gwalior time
  slot TEXT NOT NULL,              -- HH:MM, 24h
  guests INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web',      -- web | staff
  status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | arrived | no_show | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS bookings_by_slot ON bookings (date, slot, status);
CREATE INDEX IF NOT EXISTS bookings_by_phone ON bookings (phone, date);

-- Table orders. Safe to run again: it only adds what is missing.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  day TEXT NOT NULL,                        -- YYYY-MM-DD, Gwalior time
  table_no TEXT NOT NULL,                   -- '1'..'12', or 'takeaway' (staff-entered)
  name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'qr',
  status TEXT NOT NULL DEFAULT 'new',       -- new | preparing | served | paid | cancelled
  total INTEGER NOT NULL,                   -- rupees
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS orders_by_day ON orders (day, status);
CREATE TABLE IF NOT EXISTS order_items (
  order_id INTEGER NOT NULL REFERENCES orders (id),
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,                       -- copied so old orders keep their names and prices
  price INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_by_order ON order_items (order_id);
CREATE TABLE IF NOT EXISTS sold_out (item_id TEXT PRIMARY KEY);

-- Guest ratings on the note wall. Safe to run again.
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  note TEXT NOT NULL,                       -- up to 80 characters
  name TEXT NOT NULL DEFAULT '',            -- optional, up to 24
  status TEXT NOT NULL DEFAULT 'shown',     -- shown | pending | hidden
  who TEXT NOT NULL,                        -- hashed connection, for the daily cap
  day TEXT NOT NULL,                        -- YYYY-MM-DD, Gwalior time
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS reviews_by_status ON reviews (status, id);
CREATE INDEX IF NOT EXISTS reviews_by_who ON reviews (who, day);

-- Inventory. Safe to run again.
CREATE TABLE IF NOT EXISTS inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  unit TEXT NOT NULL DEFAULT 'pcs',          -- pcs, packets, kg, litres...
  qty REAL NOT NULL DEFAULT 0,
  low_at REAL,                              -- warn at or below this; NULL uses lowStockAt in worker/config.js
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Which stock items a dish uses, and how much of each per plate
CREATE TABLE IF NOT EXISTS menu_stock (
  item_id TEXT NOT NULL,                    -- dish id from worker/menu.js
  inv_id INTEGER NOT NULL,
  per REAL NOT NULL DEFAULT 1,
  PRIMARY KEY (item_id, inv_id)
);
CREATE INDEX IF NOT EXISTS menu_stock_by_inv ON menu_stock (inv_id);
-- What each order took out of stock, so a cancel puts back exactly that
CREATE TABLE IF NOT EXISTS order_stock (
  order_id INTEGER NOT NULL,
  inv_id INTEGER NOT NULL,
  qty REAL NOT NULL,
  returned INTEGER NOT NULL DEFAULT 0       -- 1 once a cancel has put it back
);
CREATE INDEX IF NOT EXISTS order_stock_by_order ON order_stock (order_id);
-- Small saved settings. table_secret signs the table QR links when TABLE_SECRET isn't set (the worker makes it on first use)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Restocks, +/- taps and edited counts (orders are in order_stock). The worker also creates this itself.
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inv_id INTEGER NOT NULL,
  day TEXT NOT NULL,                        -- YYYY-MM-DD, Gwalior time
  kind TEXT NOT NULL,                       -- new | restock | remove | count
  qty REAL NOT NULL,                        -- + came in, - went out
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS stock_moves_by_day ON stock_moves (day, inv_id);
-- Optional cost price per dish, for the profit columns on the staff Reports tab. The worker also creates this itself.
CREATE TABLE IF NOT EXISTS dish_cost (
  item_id TEXT PRIMARY KEY,                 -- dish id (menu.js id or stock-<id>)
  cost REAL NOT NULL                        -- rupees to make one plate
);
-- Bills and how they were paid (cash / upi / card). The worker also creates these, and adds orders.bill_id, itself.
CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  day TEXT NOT NULL,                        -- YYYY-MM-DD the bill was paid, Gwalior time
  table_no TEXT NOT NULL,
  items REAL NOT NULL, gst REAL NOT NULL,
  round_off REAL NOT NULL DEFAULT 0,        -- total is rounded to the nearest rupee
  total REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'paid',      -- paid | void (reopened)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS bills_by_day ON bills (day, status);
CREATE TABLE IF NOT EXISTS bill_payments (bill_id INTEGER NOT NULL, method TEXT NOT NULL, amount REAL NOT NULL);
CREATE INDEX IF NOT EXISTS bill_payments_by_bill ON bill_payments (bill_id);
