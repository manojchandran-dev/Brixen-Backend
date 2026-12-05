// Channel expenses: product costs per order (smart split on returns), the
// channel's charges, ads by month (costs.js is pure: no database).
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanItems, productCost, channelCharge, productList, buildExpenses } = require('../src/modules/expenses/channels/costs');

const items = cleanItems([
  { name: 'T-shirt', amount: 100 },
  { name: 'Packing', amount: 5, on_return: true },
  { name: 'Labour', amount: 5, on_return: true },
]);
const saved = [{ product_key: 'SKU1', product_name: 'Kids tee', items }];

// Joined rows as joinOrders gives them (paise).
const row = (no, status, extra = {}) => ({
  sub_order_no: no,
  date: '2026-11-10',
  product: 'Kids tee',
  sku: 'SKU1',
  size: '2-3 Years',
  quantity: 1,
  status,
  sale_price: 30000,
  meesho_pays: 24000,
  ...extra,
});

test('items are checked and kept in paise', () => {
  assert.deepEqual(items[0], { name: 'T-shirt', amount: 10000, on_return: false });
  assert.throws(() => cleanItems([{ name: '', amount: 1 }]), /needs a name/);
  assert.throws(() => cleanItems([{ name: 'A', amount: -1 }]), /amount/);
  assert.throws(() => cleanItems([{ name: 'A', amount: 1 }, { name: 'a', amount: 2 }]), /twice/);
});

test('delivered pays every cost; RTO and returns only the lost ones; cancelled nothing', () => {
  assert.equal(productCost('Delivered', 1, items).total, 11000);
  assert.equal(productCost('Shipped', 2, items).total, 22000);
  assert.deepEqual(productCost('RTO', 1, items).lines.map((l) => l.name), ['Packing', 'Labour']);
  assert.equal(productCost('Returned', 1, items).total, 1000);
  assert.equal(productCost('Cancelled', 1, items).total, 0);
  assert.equal(productCost('Delivered', 1, undefined).total, 0);
});

test("the channel's charge: sale minus payout; return charge on RTO; unknown without a payment", () => {
  assert.equal(channelCharge(row('a', 'Delivered')), 6000);
  assert.equal(channelCharge(row('b', 'RTO', { meesho_pays: -9000 })), 9000);
  assert.equal(channelCharge(row('c', 'Delivered', { meesho_pays: null })), null);
  assert.equal(channelCharge(row('d', 'Cancelled')), 0);
});

test('the expenses page: totals, breakdown, months, ads, uncosted products', () => {
  const rows = [
    row('1', 'Delivered'),
    row('2', 'RTO', { meesho_pays: -9000 }),
    row('3', 'Cancelled'),
    row('4', 'Delivered', { sku: 'SKU2', product: 'Frock', meesho_pays: null, date: '2026-10-02' }),
  ];
  const ads = [{ ad_date: '2026-11-03', total_cost: 5000 }, { ad_date: '2026-11-04', total_cost: 2500 }];
  const r = buildExpenses({ rows, ads, saved, query: {} });
  // 110 + 10 product; 60 + 90 charges; 75 ads.
  assert.deepEqual(r.summary, {
    orders: 3,
    product_cost: 120,
    charges: 150,
    ads: 75,
    total: 345,
    // 300 + 300 delivered, the RTO sold nothing.
    sales: 600,
    payout: 450,
    profit: 255,
    charges_waiting: 1,
    uncosted_products: 1,
    uncosted_orders: 1,
    returned_orders: 1,
    sold_orders: 2,
    delivered_orders: 2,
    shipped_orders: 0,
    rto_orders: 1,
    cancelled_orders: 1,
    // Orders 1 and 2 have payments: 300 + 0.
    sales_paid: 300,
    returned_value: 300,
  });
  // Each cost, by product: T-shirt only on the delivered piece; Packing
  // (lost on return) on the delivered and the RTO piece.
  const tee = r.breakdown.find((b) => b.name === 'T-shirt');
  assert.deepEqual(tee.products, [{ key: 'SKU1', product: 'Kids tee', each: 100, sold_pieces: 1, returned_pieces: 0, amount: 100 }]);
  const packing = r.breakdown.find((b) => b.name === 'Packing');
  assert.deepEqual(
    packing.products.map((p) => [p.each, p.sold_pieces, p.returned_pieces, p.amount]),
    [[5, 1, 1, 10]]
  );
  assert.equal(r.breakdown.find((b) => b.name === 'Ads').products, undefined);
  assert.deepEqual(r.breakdown.map((b) => [b.name, b.amount]), [
    ['T-shirt', 100],
    ['Packing', 10],
    ['Labour', 10],
    ['Channel charges', 150],
    ['Ads', 75],
  ]);
  assert.deepEqual(r.by_month.map((m) => [m.month, m.total]), [['2026-11', 345], ['2026-10', 0]]);
  assert.deepEqual(r.by_month.map((m) => [m.month, m.sales, m.profit]), [['2026-11', 300, -45], ['2026-10', 300, 300]]);
  // Per product, before ads.
  assert.deepEqual(r.by_product.map((p) => [p.key, p.orders, p.returned, p.sales, p.product_cost, p.charges, p.profit, p.has_cost]), [
    ['SKU2', 1, 0, 300, 0, 0, 300, false],
    ['SKU1', 2, 1, 300, 120, 150, 30, true],
  ]);
  assert.equal(r.items[0].sub_order_no, '2');
  assert.equal(buildExpenses({ rows, ads, saved, query: { limit: '0' } }).items.length, 0);
  assert.equal(r.items.find((i) => i.sub_order_no === '4').charges, null);

  // One product: no ads (they aren't per product); a date range.
  const one = buildExpenses({ rows, ads, saved, query: { product: 'SKU1' } });
  assert.equal(one.summary.ads, 0);
  assert.equal(one.summary.orders, 2);
  const oct = buildExpenses({ rows, ads, saved, query: { from: '2026-10-01', to: '2026-10-31' } });
  assert.equal(oct.summary.orders, 1);
  assert.equal(oct.summary.ads, 0);
});

test('product list: products from orders first, then ones added by hand', () => {
  const list = productList(
    [row('1', 'Delivered'), row('2', 'Cancelled', { sku: 'SKU9' })],
    [...saved, { product_key: 'Flipkart tee', product_name: 'Flipkart tee', items }]
  );
  assert.deepEqual(list.map((p) => [p.key, p.orders, p.per_piece, p.per_return]), [
    ['SKU1', 1, 110, 10],
    ['Flipkart tee', 0, 110, 10],
  ]);
});
