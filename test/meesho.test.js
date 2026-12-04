// Meesho channel: parsing, upload merge rules and the report, on the seller's
// real files. They hold order data, so they're not in the repo: point
// MEESHO_FIXTURES at a folder with the Orders CSV and the PREVIOUS_PAYMENT /
// OUTSTANDING_PAYMENT .xlsx files (tests using them are skipped otherwise).
//   MEESHO_FIXTURES=~/Downloads/meesho-nov npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseOrders, parsePayments, paymentKindFromName, parseDay, parseCsv } = require('../src/modules/sales/channels/meesho/parse');
const { mergeOrders, mergePayments, mergeAds, applyRows, orderKey, adKey } = require('../src/modules/sales/channels/meesho/merge');
const { buildReport, statusOf } = require('../src/modules/sales/channels/meesho/report');

const dir = process.env.MEESHO_FIXTURES;
const find = (re) => {
  if (!dir || !fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((n) => re.test(n));
  return f ? path.join(dir, f) : null;
};
const ordersFile = find(/^Orders_2026-11-01_2026-11-30.*\.csv$/);
const paidFile = find(/PREVIOUS_PAYMENT_2026-11-01_2026-11-30\.xlsx$/);
const upcomingFile = find(/OUTSTANDING_PAYMENT_2026-12-03\.xlsx$/);
const haveFiles = Boolean(ordersFile && paidFile && upcomingFile);

// Uploads into an in-memory store the way the service saves them.
function store() {
  const s = { orders: new Map(), payments: new Map(), ads: new Map() };
  s.uploadOrders = async (file) => {
    const { rows } = await parseOrders(fs.readFileSync(file), path.basename(file));
    applyRows(s.orders, mergeOrders(s.orders, rows), orderKey);
  };
  s.uploadPayments = async (file, kind) => {
    const { orders, ads } = await parsePayments(fs.readFileSync(file));
    applyRows(s.payments, mergePayments(s.payments, orders, kind), orderKey);
    applyRows(s.ads, mergeAds(s.ads, ads, kind), adKey);
  };
  s.report = () => buildReport({ orders: [...s.orders.values()], payments: [...s.payments.values()], ads: [...s.ads.values()] });
  return s;
}

test('dates never shift and accept Excel and timestamp forms', () => {
  assert.equal(parseDay('2026-11-26'), '2026-11-26');
  assert.equal(parseDay('2026-11-26 07:59:29'), '2026-11-26');
  assert.equal(parseDay('11/26/2026'), '2026-11-26');
  assert.equal(parseDay('2/30/2026'), null);
  assert.equal(parseDay('unscheduled'), null);
});

test('CSV parsing strips the BOM and handles quotes', () => {
  assert.deepEqual(parseCsv('﻿"a","b ""x"", y"\r\n1,2\n'), [['a', 'b "x", y'], ['1', '2']]);
});

test('status mapping never guesses', () => {
  assert.equal(statusOf('RTO_COMPLETE'), 'RTO');
  assert.equal(statusOf('Ready to ship'), 'Shipped');
  assert.equal(statusOf('LOST'), 'Needs check');
  // Delivered, then sent back by the customer: not unknown any more.
  assert.equal(statusOf('RETURN'), 'Returned');
  assert.equal(statusOf('Customer return'), 'Returned');
});

test('file names tell paid from upcoming', () => {
  assert.equal(paymentKindFromName('x_OUTSTANDING_PAYMENT_2026-12-03.xlsx'), 'upcoming');
  assert.equal(paymentKindFromName('x_PREVIOUS_PAYMENT_2026-11-01.xlsx'), 'paid');
  assert.equal(paymentKindFromName('payments.xlsx'), null);
});

test('a CSV with a missing column gives a clear error', async () => {
  const csv = '"Reason for Credit Entry","Sub Order No","Order Date"\n"DELIVERED","1_1","2026-11-01"\n';
  await assert.rejects(parseOrders(Buffer.from(csv), 'Orders.csv'), /missing columns: Order source, Customer State/);
});

test('a non-Meesho file is refused', async () => {
  await assert.rejects(parseOrders(Buffer.from('name,qty\nx,1\n'), 'x.csv'), /Sub Order No/);
  await assert.rejects(parsePayments(Buffer.from('not a workbook')), /couldn't be read as an Excel/);
});

test('bad rows are listed with a reason, good rows kept', async () => {
  const head = '"Reason for Credit Entry","Sub Order No","Catalog ID","Order Date","Order source","Customer State","Product Name","SKU","Size","Quantity","Supplier Listed Price (Incl. GST + Commission)","Supplier Discounted Price (Incl GST and Commision)","Packet Id"';
  const csv = `${head}\n"DELIVERED","1_1","9","2026-11-01","","Goa","P","S","M","1","100","90",\n"SHIPPED","2_1","9","yesterday","","Goa","P","S","M","1","100","90",\n`;
  const { rows, bad } = await parseOrders(Buffer.from(csv), 'Orders.csv');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sale_price, 9000);
  assert.deepEqual(bad, [{ row: 3, sub_order_no: '2_1', reason: 'Order Date "yesterday" isn\'t a date' }]);
});

test('an upcoming file never un-pays a paid order or ad charge', () => {
  const paid = new Map([['1_1', { sub_order_no: '1_1', is_paid: true, settlement: 500, live_status: 'SHIPPED' }]]);
  const [row] = mergePayments(paid, [{ sub_order_no: '1_1', settlement: 400, live_status: 'DELIVERED' }], 'upcoming');
  assert.equal(row.is_paid, true);
  assert.equal(row.settlement, 500);
  assert.equal(row.live_status, 'DELIVERED');
  const ad = { ad_date: '2026-11-01', campaign_id: 'c', deduction_date: '2026-11-05', total_cost: 10, is_deducted: true };
  const [a] = mergeAds(new Map([[adKey(ad), ad]]), [{ ...ad, total_cost: 12 }], 'upcoming');
  assert.equal(a.is_deducted, true);
  assert.equal(a.total_cost, 10);
});

test('rows survive the trip to database values and back', () => {
  const { toDb, fromDb } = require('../src/modules/sales/channels/meesho/service');
  const { Prisma } = require('@prisma/client');
  const row = {
    sub_order_no: '357351925992701763_1', order_date: '2026-11-26', product_name: 'P', sku: 'S', is_ad: false,
    live_status: 'DELIVERED', listing_price: 20700, is_paid: false, payment_date: null, settlement: 19974,
    sale_amount: 20700, return_amount: 0, shipping_charge: 607, return_shipping_charge: 0, tcs: 99, tds: 20,
  };
  const db = toDb('payments', 7, row);
  assert.equal(db.settlement, '199.74');
  assert.equal(db.order_date.toISOString(), '2026-11-26T00:00:00.000Z');
  // As Prisma hands them back: Decimal and Date.
  const back = { ...db };
  for (const k of ['listing_price', 'settlement', 'sale_amount', 'return_amount', 'shipping_charge', 'return_shipping_charge', 'tcs', 'tds']) {
    back[k] = new Prisma.Decimal(db[k]);
  }
  const r = fromDb('payments', back);
  for (const k of Object.keys(row)) assert.deepEqual(r[k], row[k], k);
});

test('November files: outstanding -> paid -> outstanding -> orders twice', { skip: !haveFiles && 'set MEESHO_FIXTURES' }, async () => {
  const s = store();
  await s.uploadPayments(upcomingFile, 'upcoming');
  await s.uploadPayments(paidFile, 'paid');
  await s.uploadPayments(upcomingFile, 'upcoming');
  await s.uploadOrders(ordersFile);
  await s.uploadOrders(ordersFile);
  const r = s.report();

  assert.equal(r.kpis.orders, 19);
  assert.deepEqual(r.status_counts, { Delivered: 12, Shipped: 2, Cancelled: 3, RTO: 2 });
  assert.equal(r.kpis.received, 1183.1);
  assert.equal(r.kpis.coming_soon, 357.05);
  assert.equal(r.kpis.after_delivery, 505.09);
  assert.equal(r.kpis.ads_cut, 1038.97);
  assert.equal(r.kpis.order_money, 3084.21);
  assert.equal(r.kpis.left_per_pack, 146.09);
  assert.equal(r.summary.ads_share, 34);
  assert.deepEqual(
    r.bank_payments.map((d) => [d.date, d.status, d.you_get]),
    [
      ['2026-11-25', 'received', 559.55],
      ['2026-11-30', 'received', 623.55],
      ['2026-12-03', 'upcoming', 216.17],
      ['2026-12-04', 'upcoming', -58.86],
      ['2026-12-09', 'upcoming', 199.74],
    ]
  );
  assert.equal(r.rto.orders, 2);
  assert.equal(r.rto.sales_lost, 330);
  assert.equal(r.rto.meesho_charge, 0);
  assert.equal(r.rto.ad_waste_estimate, 122.23);
  assert.equal(r.orders.find((o) => o.sub_order_no === '357351925992701763_1').date, '2026-11-26');
  // Uploaded twice, kept once.
  assert.equal(new Set(r.orders.map((o) => o.sub_order_no)).size, r.orders.length);
});

test('paid file before the upcoming one gives the same report', { skip: !haveFiles && 'set MEESHO_FIXTURES' }, async () => {
  const a = store();
  await a.uploadPayments(paidFile, 'paid');
  await a.uploadPayments(upcomingFile, 'upcoming');
  await a.uploadOrders(ordersFile);
  const b = store();
  await b.uploadOrders(ordersFile);
  await b.uploadPayments(upcomingFile, 'upcoming');
  await b.uploadPayments(paidFile, 'paid');
  assert.deepEqual(a.report().kpis, b.report().kpis);
});

test('products: one row per SKU, clean name, counts by status, filter in the list', () => {
  const { listOrders } = require('../src/modules/sales/channels/meesho/report');
  const order = (no, sku, name, status, extra = {}) => ({
    sub_order_no: no, order_date: '2026-11-20', product_name: name, sku, status_raw: status, sale_price: 30000, is_ad: false, ...extra,
  });
  const orders = [
    order('1_1', 'A', 'Shorts – Pack of 6', 'DELIVERED', { is_ad: true }),
    order('2_1', 'A', 'Shorts ? Pack of 6', 'DELIVERED'),
    order('3_1', 'A', 'Shorts ? Pack of 6', 'CANCELLED'),
    order('4_1', 'B', 'T-Shirt Set', 'RETURN'),
  ];
  const r = buildReport({ orders });
  assert.equal(r.status_counts.Returned, 1);
  assert.equal(r.status_counts['Needs check'], undefined);
  assert.equal(r.products.length, 2);
  const [a, b] = r.products;
  assert.equal(a.product, 'Shorts – Pack of 6'); // not the "?" spelling
  assert.deepEqual([a.orders, a.delivered, a.cancelled, a.ad_orders, a.sale_value], [3, 2, 1, 1, 600]);
  assert.equal(b.returned, 1);
  assert.ok(r.orders.every((o) => !o.product.includes('?')));
  const { joinOrders } = require('../src/modules/sales/channels/meesho/report');
  const page = listOrders(joinOrders(orders, []), { product: 'A', today: '2026-11-20' });
  assert.equal(page.total, 3);
  assert.deepEqual(page.products.map((p) => [p.key, p.orders]), [['A', 3], ['B', 1]]);
});

test('sizes: which sell most, labels tidied, orders without a size counted', () => {
  const o = (no, size, status = 'DELIVERED') => ({
    sub_order_no: no, order_date: '2026-11-20', product_name: 'Shorts', sku: 'A', size, status_raw: status, sale_price: 30000, is_ad: false,
  });
  const r = buildReport({
    orders: [o('1_1', '2-3 Years'), o('2_1', '2-3 years '), o('3_1', '3-4 Years', 'RTO_COMPLETE'), o('4_1', null)],
  });
  assert.deepEqual(
    r.by_size.sizes.map((s) => [s.size, s.orders, s.delivered, s.rto]),
    [['2-3 Years', 2, 2, 0], ['3-4 Years', 1, 0, 1]]
  );
  assert.equal(r.by_size.missing, 1);
  assert.deepEqual(r.products[0].sizes, [{ size: '2-3 Years', orders: 2 }, { size: '3-4 Years', orders: 1 }]);
});

test('a Paid file row without a Transaction ID is not paid yet: its day is processing', () => {
  const { mergePayments } = require('../src/modules/sales/channels/meesho/merge');
  const row = (no, transferred) => ({ sub_order_no: no, payment_date: '2026-12-03', settlement: 31673, transferred });
  const [sent, waiting, old] = mergePayments(new Map(), [row('A_1', true), row('B_1', false), row('C_1', null)], 'paid');
  assert.equal(sent.is_paid, true);
  assert.equal(waiting.is_paid, false);
  assert.equal(old.is_paid, true); // an older file with no Transaction ID column
  assert.ok(!('transferred' in sent)); // never saved

  // As in the 1-4 Dec file: 3 Dec has an order (no transfer yet) and ads cut.
  const r = buildReport({
    payments: [{ ...waiting, sub_order_no: 'B_1', order_date: '2026-11-18', live_status: 'DELIVERED' }],
    ads: [{ ad_date: '2026-12-01', campaign_id: 'c', deduction_date: '2026-12-03', total_cost: 10056, is_deducted: true }],
    today: '2026-12-04',
  });
  const dec3 = r.bank_payments.find((d) => d.date === '2026-12-03');
  assert.equal(dec3.status, 'processing');
  assert.equal(dec3.you_get, 216.17);
  assert.equal(r.kpis.received, 0);
  assert.equal(r.kpis.coming_soon, 216.17);
});

test('report for a period: orders placed in it, their payments, and ads for those days', () => {
  const order = (no, date) => ({
    sub_order_no: no, order_date: date, product_name: 'Shorts', sku: 'A', status_raw: 'DELIVERED', sale_price: 30000, is_ad: false,
  });
  const pay = (no, settlement) => ({
    sub_order_no: no, order_date: null, payment_date: '2026-12-01', settlement, is_paid: true, live_status: 'Delivered', return_shipping_charge: 0,
  });
  const ad = (day, cost) => ({ ad_date: day, deduction_date: day, total_cost: cost, is_deducted: true });
  const all = {
    orders: [order('1_1', '2026-10-05'), order('2_1', '2026-11-10'), order('3_1', '2026-11-20')],
    payments: [pay('1_1', 25000), pay('2_1', 26000), pay('3_1', 27000)],
    ads: [ad('2026-10-05', 1000), ad('2026-11-11', 2000)],
    today: '2026-12-04',
  };
  const whole = buildReport(all);
  assert.equal(whole.kpis.orders, 3);
  assert.equal(whole.kpis.ads_cut, 30);
  const nov = buildReport({ ...all, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(nov.kpis.orders, 2);
  assert.equal(nov.kpis.order_money, 530);
  assert.equal(nov.kpis.ads_cut, 20);
  assert.equal(nov.kpis.received, 510); // 530 − 20 ads
  // A bad date is ignored (all time).
  assert.equal(buildReport({ ...all, from: 'soon' }).kpis.orders, 3);
});
