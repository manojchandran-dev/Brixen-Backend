// The paged Meesho order list (GET /:channel/orders): newest first, 10 a page,
// search and filters, and the date-tab counts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { listOrders } = require('../src/modules/sales/channels/meesho/report');

// 25 orders, one a day from 1 Nov to 25 Nov 2026; 1, 6, 11, 16 and 21 Nov are
// RTO ad orders.
const rows = Array.from({ length: 25 }, (_, i) => {
  const d = String(i + 1).padStart(2, '0');
  return {
    sub_order_no: `3573519259927017${d}_1`,
    date: `2026-11-${d}`,
    product: i === 3 ? 'Girls Cotton Frock' : 'Kids Shorts',
    sku: null,
    size: 'M',
    state: i === 7 ? 'Kerala' : 'Tamil Nadu',
    is_ad: i % 5 === 0,
    sale_price: 20700,
    status: i % 5 === 0 ? 'RTO' : 'Delivered',
    payment: i % 5 === 0 ? 'Returned (₹0)' : 'Paid',
    payment_date: null,
    meesho_pays: i % 5 === 0 ? null : 19974,
  };
});

test('10 a page, newest first, then the next 10', () => {
  const p1 = listOrders(rows, {});
  assert.equal(p1.limit, 10);
  assert.equal(p1.orders.length, 10);
  assert.equal(p1.total, 25);
  assert.equal(p1.has_more, true);
  assert.equal(p1.orders[0].date, '2026-11-25');
  assert.equal(p1.orders[9].date, '2026-11-16');
  // Rupees, not paise.
  assert.equal(p1.orders[0].sale_price, 207);
  const p3 = listOrders(rows, { offset: '20', limit: '10' });
  assert.equal(p3.orders.length, 5);
  assert.equal(p3.has_more, false);
  assert.equal(p3.orders[4].date, '2026-11-01');
});

test('limit is kept between 1 and 100', () => {
  assert.equal(listOrders(rows, { limit: '0' }).limit, 10);
  assert.equal(listOrders(rows, { limit: '-3' }).limit, 1);
  assert.equal(listOrders(rows, { limit: '5000' }).limit, 100);
});

test('search, status, payment and type filter; dates narrow the page', () => {
  assert.equal(listOrders(rows, { search: 'frock' }).total, 1);
  assert.equal(listOrders(rows, { search: 'kerala' }).total, 1);
  assert.equal(listOrders(rows, { search: '701712' }).total, 1);
  assert.equal(listOrders(rows, { status: 'RTO' }).total, 5);
  assert.equal(listOrders(rows, { payment: 'Paid' }).total, 20);
  assert.equal(listOrders(rows, { type: 'ad' }).total, 5);
  assert.equal(listOrders(rows, { type: 'normal' }).total, 20);
  const range = listOrders(rows, { from: '2026-11-10', to: '2026-11-12' });
  assert.equal(range.total, 3);
  assert.deepEqual(range.orders.map((o) => o.date), ['2026-11-12', '2026-11-11', '2026-11-10']);
});

test('tab counts use the app\'s today, after search and filters', () => {
  const r = listOrders(rows, { today: '2026-11-25', from: '2026-11-25', to: '2026-11-25' });
  assert.deepEqual(r.counts, { all: 25, today: 1, week: 7, month: 25 });
  assert.equal(r.total, 1);
  assert.deepEqual(listOrders(rows, { today: '2026-11-25', status: 'RTO' }).counts, { all: 5, today: 0, week: 1, month: 5 });
  // A new month: nothing this month yet.
  assert.equal(listOrders(rows, { today: '2026-12-02' }).counts.month, 0);
});

test('filter choices and the empty flag', () => {
  const r = listOrders(rows, {});
  assert.deepEqual(r.statuses, ['Delivered', 'RTO']);
  assert.deepEqual(r.payments, ['Paid', 'Returned (₹0)']);
  assert.equal(r.empty, false);
  assert.equal(listOrders([], {}).empty, true);
});

test('an order only in a payment file is flagged (no size or state)', () => {
  const { joinOrders } = require('../src/modules/sales/channels/meesho/report');
  const rows = joinOrders(
    [{ sub_order_no: 'A_1', order_date: '2026-11-19', status_raw: 'DELIVERED', size: 'M', customer_state: 'Kerala', sale_price: 35000 }],
    [
      { sub_order_no: 'A_1', live_status: 'Delivered', is_paid: true, settlement: 34284 },
      { sub_order_no: 'B_1', order_date: '2026-11-19', live_status: 'Delivered', is_paid: true, settlement: 34284, listing_price: 35000 },
    ]
  );
  const page = listOrders(rows, {});
  const a = page.orders.find((o) => o.sub_order_no === 'A_1');
  const b = page.orders.find((o) => o.sub_order_no === 'B_1');
  assert.equal(a.in_orders_file, true);
  assert.equal(a.size, 'M');
  assert.equal(b.in_orders_file, false);
  assert.equal(b.size, null);
});
