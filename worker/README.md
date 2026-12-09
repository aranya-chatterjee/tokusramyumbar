# Bookings and table orders: how it runs

The site now runs as one Cloudflare Worker. It serves the static pages as before, and answers the booking API at `/api/*`. Bookings are stored in a Cloudflare D1 database. Everything fits in Cloudflare's free plan.

- Guests pick a date, see the times that still have seats, and get a booking code straight away.
- A slot can't be overbooked. The seat check and the insert happen in one database statement.
- Staff get a Telegram message and/or an email for every new booking.
- Staff open `/staff/` with a PIN to see the day's bookings, mark arrived / no-show / cancelled, and add phone or walk-in bookings.
- If the API can't be reached, or the group is 9 or more, the form falls back to the prefilled WhatsApp message.

Rules (hours, seats per slot, biggest group, how far ahead, number of tables) live in `worker/config.js`.

## Table orders

- Each table has a QR card linking to `/order/?table=N&k=KEY`. The key is signed for that one table, so the order page locks to it and the worker turns down an order if someone edits the table number. Links without a key don't work. Print the cards from `/staff/qr.html` (also linked from the staff Menu tab).
- Guests pick dishes, add a note, and send the order. They see it go from Received to Being made to Served on their phone, and pay at the counter.
- Staff see orders on the Orders tab of `/staff/`: New, Preparing, Served. Tap a table chip to see that table's bill and mark it paid.
- The Menu tab marks dishes sold out for the day.
- Dishes, categories and prices live in `worker/menu.js`. Prices are worked out on the server, so a guest can't change them.
- New orders go to the staff Telegram group once Telegram is set up.

## Inventory

- The Inventory tab on `/staff/` lists stock items (name, unit, how many are in stock). Staff can add, edit and delete items, set counts, tap −1 / +1, or Restock to add a delivery.
- Each stock item can be linked to the dishes that use it, with how much one plate takes (for example 1 packet, or 0.1 kg of paneer). The first time, "Make one stock item per dish" creates one item per dish, linked at 1 per plate.
- Every table order takes its dishes' stock off straight away. Cancelling an order puts that stock back; reopening a cancelled order takes it again.
- When a linked item can't cover one more plate, the dish shows as sold out on the order page and on the website's menu, and guests can't order it. Guests can't order more plates than the stock covers. Dishes with no links work as before.
- Any stock item can also be sold on its own (drinks, desserts, extras): give it a price, a menu section and an optional veg mark on the Inventory tab. It then shows on the order page and in the staff New order panel (a section name matching a menu tab joins that tab, any other name gets its own tab), and each one sold takes 1 off its stock. Leave the price empty for things only used inside dishes. The worker adds the `price`, `section` and `veg` columns to the live table itself.
- When an item is at or below its warning level, every staff tab shows "hey! we running out of [item]". The default level is `lowStockAt` in `worker/config.js` (5); each item can set its own on the Inventory tab.
- Stock counts are never shown to guests, only sold out or not.

## Taking payment

- On the Orders tab, Paid (on a served order) and "Take payment for whole table" open a payment sheet: Cash, UPI, Card or Split. Cash works out the change to give back. Split takes amounts per method and only confirms once they add up to the bill.
- A bill is items + GST, rounded to the nearest rupee. One bill can cover all of a table's open orders. Each bill gets a code (BL-...).
- Paid orders show how they were paid. Reopening a paid order reopens its whole bill and drops that payment.
- The worker makes the `bills` and `bill_payments` tables and the `orders.bill_id` column itself. Orders marked paid before this show "method not recorded".

## Reports

- The Reports tab on `/staff/` shows sales for Today, Yesterday, 7 days, 30 days, this month or any custom range (Gwalior days): sales before GST, GST, total with GST, paid orders, average bill, and the change against the same length of time just before.
- Sales count paid orders only. Cancelled orders and orders not yet paid are shown separately.
- Charts: sales per day, busy hours (by the time an order was placed), busiest weekdays (average per open day). Lists: dishes best to worst (dishes that sold nothing are at the bottom), sections, tables vs takeaway, QR vs staff-entered, bookings with arrived / no-show, and the rating wall average.
- How it was paid: cash, UPI and card totals and the cash that should be in the drawer, counted on the day each bill was paid.
- Download CSV gives the accountant one row per order (with GST), one row per day, or one row per dish.
- Profit is optional: type a cost per plate for a dish under "Dish costs" and the dish list shows profit and margin for it. Dishes without a cost show no profit. Costs are today's values, applied to the whole range. The worker makes the `dish_cost` table itself.

After pulling these changes into a site that is already live, run the database setup once more (it only adds the new tables) and deploy:

```
npx wrangler d1 execute tokus-bookings --remote --file=worker/schema.sql
npx wrangler deploy
```

## One-time setup

Run these from the repo folder. Needs Node 18+.

```
npx wrangler login
npx wrangler d1 create tokus-bookings          # copy the database_id it prints into wrangler.toml
npx wrangler d1 execute tokus-bookings --remote --file=worker/schema.sql
npx wrangler secret put STAFF_PIN              # a long passphrase, not 1234
npx wrangler secret put TABLE_SECRET           # optional: without it the worker makes its own secret and keeps it in D1. Changing it means reprinting every QR card from /staff/qr.html
```

Telegram alerts (optional):

1. In Telegram, message @BotFather, send `/newbot`, and copy the token.
2. Make a staff group, add the bot, send any message in the group.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the group's `chat.id` (a negative number).
4. `npx wrangler secret put TELEGRAM_BOT_TOKEN` and `npx wrangler secret put TELEGRAM_CHAT_ID`.

Email alerts (optional): turn on Email Routing for tokusramyumbar.com in the Cloudflare dashboard, add the staff inbox as a verified destination address, and put that address in `ALERT_TO` in `wrangler.toml`.

Then deploy:

```
npx wrangler deploy
```

In the Cloudflare dashboard, open the `tokusramyumbar` Worker, go to Settings, then Domains & Routes, and add `tokusramyumbar.com` as a custom domain.

## Try it locally

```
npx wrangler d1 execute tokus-bookings --local --file=worker/schema.sql
echo "STAFF_PIN=test" > .dev.vars
npx wrangler dev
```

Open http://localhost:8787 for the site and http://localhost:8787/staff/ for the staff page.
