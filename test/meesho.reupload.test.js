// Uploading the same Meesho file twice never makes duplicates: the real
// upload code (service.js) runs against an in-memory stand-in for the
// database that, like Postgres, refuses a second row with the same key.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// The stand-in, keyed like the real table: (company_id, sub_order_no).
const orders = new Map();
const uploads = [];
const key = (company_id, no) => `${company_id}|${no}`;
const db = {
  meesho_orders: {
    count: async ({ where }) => where.sub_order_no.in.filter((n) => orders.has(key(where.company_id, n))).length,
    findMany: async ({ where }) =>
      where.sub_order_no.in.map((n) => orders.get(key(where.company_id, n))).filter(Boolean),
    deleteMany: async ({ where }) => {
      for (const n of where.sub_order_no.in) orders.delete(key(where.company_id, n));
    },
    createMany: async ({ data }) => {
      for (const r of data) {
        const k = key(r.company_id, r.sub_order_no);
        if (orders.has(k)) throw new Error(`Unique constraint failed: ${k}`);
        orders.set(k, r);
      }
    },
  },
  meesho_uploads: { create: async ({ data }) => uploads.push(data) },
  $transaction: async (fn) => fn(db),
  $executeRaw: async () => 0,
};
require.cache[path.resolve(__dirname, '../src/prisma/client.js')] = { exports: db };
const { uploadOrders } = require('../src/modules/sales/channels/meesho/service');

const csv = (status) =>
  Buffer.from(
    [
      'Reason for Credit Entry,Sub Order No,Order Date,Order source,Customer State,Product Name,SKU,Size,Quantity,' +
        'Supplier Listed Price (Incl. GST + Commission),Supplier Discounted Price (Incl GST and Commision)',
      `${status},357351925992701763_1,2026-11-26,Ad Order,Kerala,Kids Shorts,SKU1,M,1,250,207`,
      'SHIPPED,357000000011111111_1,2026-11-29,Normal,Tamil Nadu,Girls Frock,SKU2,2-3Y,1,300,249',
    ].join('\n')
  );
const file = (status = 'SHIPPED') => ({ originalname: 'Orders_2026-11.csv', buffer: csv(status) });

test('the same Orders file twice: 2 orders saved, not 4', async () => {
  const first = await uploadOrders(53, 1, file(), { preview: true });
  assert.equal(first.rows_found, 2);
  assert.equal(first.already_saved, 0);
  assert.equal(first.new_rows, 2);
  await uploadOrders(53, 1, file(), { preview: false });
  assert.equal(orders.size, 2);

  // Again: the preview says both are already saved; saving updates them.
  const again = await uploadOrders(53, 1, file(), { preview: true });
  assert.equal(again.already_saved, 2);
  assert.equal(again.new_rows, 0);
  await uploadOrders(53, 1, file(), { preview: false });
  assert.equal(orders.size, 2);
  assert.equal(uploads.length, 2); // the upload history keeps both
});

test('a newer file with the same orders updates them in place', async () => {
  await uploadOrders(53, 1, file('DELIVERED'), { preview: false });
  assert.equal(orders.size, 2);
  assert.equal(orders.get(key(53, '357351925992701763_1')).status_raw, 'DELIVERED');
});

test('another company uploading the same file gets its own copy', async () => {
  const other = await uploadOrders(54, 1, file(), { preview: true });
  assert.equal(other.already_saved, 0);
  await uploadOrders(54, 1, file(), { preview: false });
  assert.equal(orders.size, 4);
});

test('an order twice in one file is skipped and said so', async () => {
  const twice = {
    originalname: 'Orders.csv',
    buffer: Buffer.concat([csv('SHIPPED'), Buffer.from('\nSHIPPED,357000000011111111_1,2026-11-29,Normal,Kerala,Girls Frock,SKU2,2-3Y,1,300,249')]),
  };
  const r = await uploadOrders(53, 1, twice, { preview: true });
  assert.equal(r.rows_found, 2);
  assert.equal(r.bad_rows.length, 1);
  assert.match(r.bad_rows[0].reason, /twice/);
});
