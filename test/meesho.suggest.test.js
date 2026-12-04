// What to upload next: the saved rows say which file is missing, for which
// month, and why.
const test = require('node:test');
const assert = require('node:assert/strict');
const { suggestUploads } = require('../src/modules/sales/channels/meesho/suggest');

const TODAY = '2026-12-04';
const order = (no, date, extra = {}) => ({
  sub_order_no: no, order_date: date, status_raw: 'DELIVERED', is_ad: false, sale_price: 0, ...extra,
});
const pay = (no, date, extra = {}) => ({
  sub_order_no: no, order_date: date, live_status: 'DELIVERED', is_ad: false, is_paid: true, payment_date: '2026-11-20', ...extra,
});
const fresh = { upcoming: { uploaded_at: '2026-12-03T10:00:00Z' } };
const kinds = (r) => r.items.map((i) => `${i.kind}:${i.month ?? '-'}`);

test('nothing uploaded: start with the Orders file', () => {
  const r = suggestUploads({ today: TODAY });
  assert.deepEqual(kinds(r), ['orders:-']);
});

test('all there: nothing to suggest', () => {
  const r = suggestUploads({
    orders: [order('1_1', '2026-11-10')],
    payments: [pay('1_1', '2026-11-10')],
    gst: [{ order_date: '2026-11-10', gst_kind: 'sale' }],
    uploads: fresh,
    today: TODAY,
  });
  assert.deepEqual(r, { items: [], total: 0 });
});

test('orders only in payment files: the Orders file for that month', () => {
  const r = suggestUploads({
    payments: [pay('1_1', '2026-05-03'), pay('2_1', '2026-05-20'), pay('3_1', '2026-06-01')],
    gst: ['2026-05-03', '2026-06-01'].map((d) => ({ order_date: d, gst_kind: 'sale' })),
    uploads: fresh,
    today: TODAY,
  });
  assert.deepEqual(kinds(r), ['orders:2026-06', 'orders:2026-05']);
  assert.equal(r.items[1].title, 'Upload the Orders file for May 2026');
  assert.match(r.items[1].reason, /2 orders .* size and customer state/);
});

test('a payment date has passed but no Paid file: the Paid file for that month', () => {
  const r = suggestUploads({
    orders: [order('1_1', '2026-11-10')],
    payments: [pay('1_1', '2026-11-10', { is_paid: false, payment_date: '2026-12-03' })],
    ads: [{ ad_date: '2026-11-29', deduction_date: '2026-12-03', is_deducted: false }],
    gst: [{ order_date: '2026-11-10', gst_kind: 'sale' }],
    uploads: fresh,
    today: TODAY,
  });
  assert.deepEqual(kinds(r), ['paid:2026-12']);
  assert.match(r.items[0].reason, /1 payment and 1 ad charge due by 3 Dec/);
});

test('orders in no payment file: recent -> Upcoming, older -> payment files for the month; cancelled skipped', () => {
  const r = suggestUploads({
    orders: [
      order('1_1', '2026-11-25'),
      order('2_1', '2026-08-02', { status_raw: 'SHIPPED' }),
      order('3_1', '2026-08-03', { status_raw: 'CANCELLED' }),
    ],
    gst: [{ order_date: '2026-11-25', gst_kind: 'sale' }],
    uploads: fresh,
    today: TODAY,
  });
  assert.deepEqual(kinds(r), ['upcoming:-', 'paid:2026-08']);
  assert.match(r.items[1].reason, /1 order from August 2026/);
});

test('ad orders but no ad charges; delivered month with no GST; old Upcoming file', () => {
  const r = suggestUploads({
    orders: [order('1_1', '2026-10-05', { is_ad: true })],
    payments: [pay('1_1', '2026-10-05', { is_ad: true })],
    uploads: { upcoming: { uploaded_at: '2026-11-20T10:00:00Z' } },
    today: TODAY,
  });
  assert.deepEqual(kinds(r), ['ads:2026-10', 'gst:2026-10', 'upcoming:-']);
  assert.match(r.items[2].reason, /20 Nov \(14 days ago\)/);
});

test('this month: no Ads or GST nagging yet (Meesho sends them later)', () => {
  const r = suggestUploads({
    orders: [order('1_1', '2026-12-01', { is_ad: true })],
    payments: [pay('1_1', '2026-12-01', { is_ad: true, is_paid: false, payment_date: '2026-12-20' })],
    uploads: fresh,
    today: TODAY,
  });
  assert.deepEqual(r.items, []);
});

test('capped at the limit, total counts all', () => {
  const payments = ['01', '02', '03', '04', '05'].map((m, i) => pay(`${i}_1`, `2026-${m}-10`));
  const r = suggestUploads({
    payments,
    gst: payments.map((p) => ({ order_date: p.order_date, gst_kind: 'sale' })),
    uploads: fresh,
    today: TODAY,
    limit: 3,
  });
  assert.equal(r.items.length, 3);
  assert.equal(r.total, 5);
});
