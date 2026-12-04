// The channel routes over HTTP, with previews only (they only read from the
// database: how many rows are already saved). Real files from
// MEESHO_FIXTURES, as in meesho.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const routes = require('../src/modules/sales/channels/routes');
const errorHandler = require('../src/middleware/error.middleware');

const dir = process.env.MEESHO_FIXTURES;
const find = (re) => {
  if (!dir || !fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((n) => re.test(n));
  return f ? path.join(dir, f) : null;
};
const ordersFile = find(/^Orders_.*\.csv$/);
const paidFile = find(/PREVIOUS_PAYMENT.*\.xlsx$/);
const upcomingFile = find(/OUTSTANDING_PAYMENT.*\.xlsx$/);

let server;
let base;
test.before(async () => {
  const app = express();
  app.use('/sales/channels', routes);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/sales/channels`;
});
test.after(() => server.close());

async function post(url, name, bytes) {
  const form = new FormData();
  if (name) form.append('file', new Blob([bytes]), name);
  const res = await fetch(base + url, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

test('orders preview reads the real file', { skip: !ordersFile && 'set MEESHO_FIXTURES' }, async () => {
  const r = await post('/meesho/orders?company_id=1&preview=1', path.basename(ordersFile), fs.readFileSync(ordersFile));
  assert.equal(r.status, 200);
  assert.equal(r.body.data.rows_found, 18);
  assert.deepEqual(r.body.data.bad_rows, []);
});

test('payment previews count orders and ad charges', { skip: !(paidFile && upcomingFile) && 'set MEESHO_FIXTURES' }, async () => {
  const paid = await post('/meesho/payments?kind=paid&company_id=1&preview=1', path.basename(paidFile), fs.readFileSync(paidFile));
  assert.equal(paid.status, 200);
  assert.equal(paid.body.data.rows_found, 12);
  assert.equal(paid.body.data.ads_found, 44);
  const up = await post('/meesho/payments?kind=upcoming&company_id=1&preview=1', path.basename(upcomingFile), fs.readFileSync(upcomingFile));
  assert.equal(up.body.data.rows_found, 4);
  assert.equal(up.body.data.ads_found, 6);
});

test('the wrong payment file in a card is refused, before saving', { skip: !(paidFile && upcomingFile) && 'set MEESHO_FIXTURES' }, async () => {
  // Without preview: refused before anything is written.
  const r = await post('/meesho/payments?kind=paid&company_id=1', path.basename(upcomingFile), fs.readFileSync(upcomingFile));
  assert.equal(r.status, 409);
  assert.match(r.body.message, /OUTSTANDING_PAYMENT \(upcoming\) file.*Upcoming \(outstanding payments\) card/);
  const r2 = await post('/meesho/payments?kind=upcoming&company_id=1', path.basename(paidFile), fs.readFileSync(paidFile));
  assert.equal(r2.status, 409);
});

test('a CSV with a missing column names it', async () => {
  const csv = '"Reason for Credit Entry","Sub Order No","Order Date","Order source","Customer State","Product Name","SKU","Size","Quantity","Supplier Listed Price (Incl. GST + Commission)"\n';
  const r = await post('/meesho/orders?company_id=1&preview=1', 'Orders.csv', csv);
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'The Orders file is missing column: Supplier Discounted Price');
});

test('only .csv/.xlsx, at most 10 MB, and a file is needed', async () => {
  assert.match((await post('/meesho/orders?company_id=1&preview=1', 'orders.pdf', 'x')).body.message, /Only \.csv or \.xlsx/);
  assert.match((await post('/meesho/orders?company_id=1&preview=1', 'big.csv', Buffer.alloc(10 * 1024 * 1024 + 1))).body.message, /over 10 MB/);
  assert.match((await post('/meesho/orders?company_id=1&preview=1')).body.message, /Choose a file/);
  assert.match((await post('/meesho/payments?kind=paid&company_id=1&preview=1', 'orders.csv', 'a')).body.message, /Payment files are \.xlsx/);
});

test('Flipkart and Amazon are coming soon, others unknown', async () => {
  const f = await post('/flipkart/orders?company_id=1&preview=1', 'a.csv', 'a');
  assert.equal(f.status, 400);
  assert.match(f.body.message, /Flipkart upload support will be added soon/);
  assert.equal((await post('/ebay/orders?company_id=1', 'a.csv', 'a')).status, 404);
});
