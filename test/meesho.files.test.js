// One upload for all Meesho files: each file's kind is found from its
// contents (Orders CSV, payment workbooks or their .zip, Ads cost, GST
// report), saved in a sensible order, and never duplicated.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { detectKind, parseGst, paymentKindFromRows, unzip } = require('../src/modules/sales/channels/meesho/parse');
const { gstSummary, joinOrders } = require('../src/modules/sales/channels/meesho/report');

// ── Sample files, shaped like the seller's ──────────────────────────────────

const ordersCsv = Buffer.from(
  [
    'Reason for Credit Entry,Sub Order No,Order Date,Order source,Customer State,Product Name,SKU,Size,Quantity,' +
      'Supplier Listed Price (Incl. GST + Commission),Supplier Discounted Price (Incl GST and Commision)',
    'DELIVERED,357351925992701763_1,2026-11-26,Normal,Kerala,Kids Shorts,SKU1,M,1,250,207',
  ].join('\n')
);

// The GST report as in the screenshot (snake_case headers).
const GST_HEADER =
  'identifier,sup_name,gstin,sub_order_num,order_date,hsn_code,quantity,gst_rate,total_taxable_sale_value,tax_amount,' +
  'total_invoice_value,taxable_shipping,end_customer_state_new,enrollment_no,cancel_return_date,manifest_date,' +
  'transaction_type,ecommerce_gstin,financial_year,month_number,supplier_id';
const gstCsv = (rows) =>
  Buffer.from(
    [
      GST_HEADER,
      ...rows.map(([no, rate, taxable, tax, state]) =>
        `sdmx3,MJP-Tex,33BOZPP8039Q1ZQ,${no},2026-02-24,6209,1,${rate},${taxable},${tax},${taxable + tax},86.66,${state},,2026-03-03,2026-03-07,null,33AAACM9312R1CV,2026,3,3777222`
      ),
    ].join('\n')
  );
const GST_ROWS = [
  ['257724373817420000_1', 5, 314.29, 15.71, 'UTTAR PRADESH'],
  ['357351925992701763_1', 5, 294.29, 14.71, 'KERALA'],
  ['900000000000000001_1', 12, 220.0, 26.4, 'UTTAR PRADESH'],
];

const PAYMENT_HEADER = [
  'Sub Order No', 'Order Date', 'Product Name', 'Supplier SKU', 'Order source', 'Live Order Status',
  'Listing Price (Incl. taxes)', 'Payment Date', 'Final Settlement Amount', 'Total Sale Amount',
  'Total Sale Return Amount', 'Shipping Charge', 'Return Shipping Charge', 'TCS', 'TDS',
];
async function paymentXlsx(paymentDate) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Order Payments');
  ws.addRow(PAYMENT_HEADER);
  ws.addRow(['357351925992701763_1', '2026-11-26', 'Kids Shorts', 'SKU1', 'Normal', 'DELIVERED', '207', paymentDate, '199.74', '207', '0', '-6.07', '0', '-0.99', '-0.2']);
  const ads = wb.addWorksheet('Ads Cost');
  ads.addRow(['Deduction Duration', 'Deduction Date', 'Campaign ID', 'Ad Cost', 'Credits / Waivers / Discounts', 'Ad Cost incl. Credits/Waivers/Discounts', 'GST', 'Total Ads Cost']);
  ads.addRow(['2026-11-23', '2026-11-25', '28175855', '43.54', '0', '-43.54', '-7.84', '-51.38']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const adsCsv = Buffer.from(
  [
    'Deduction Duration,Deduction Date,Campaign ID,Ad Cost,Credits / Waivers / Discounts,Ad Cost incl. Credits/Waivers/Discounts,GST,Total Ads Cost',
    '2026-11-26,2026-11-30,28175855,26.92,0,-26.92,-4.85,-31.77',
  ].join('\n')
);
async function zipOf(files) {
  const z = new JSZip();
  for (const [name, buf] of files) z.file(name, buf);
  z.file('__MACOSX/._x.xlsx', 'junk');
  z.file('readme.txt', 'not a data file');
  return z.generateAsync({ type: 'nodebuffer' });
}

// ── Parsing and detection ───────────────────────────────────────────────────

test('each file is told apart by its contents, not its name', async () => {
  assert.equal(await detectKind(ordersCsv, 'whatever.csv'), 'orders');
  assert.equal(await detectKind(gstCsv(GST_ROWS), 'report.csv'), 'gst');
  assert.equal(await detectKind(adsCsv, 'a.csv'), 'ads');
  assert.equal(await detectKind(await paymentXlsx('2026-11-30'), 'x.xlsx'), 'payments');
  assert.equal(await detectKind(Buffer.from('name,age\nA,3'), 'people.csv'), null);
  assert.equal(await detectKind(Buffer.from('not excel'), 'broken.xlsx'), null);
});

test('the GST report: rate, taxable value, tax and state per sub-order', async () => {
  const { rows, bad } = await parseGst(gstCsv(GST_ROWS), 'gst_sales.csv');
  assert.deepEqual(bad, []);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    { ...rows[0] },
    {
      sub_order_no: '257724373817420000_1', gst_kind: 'sale', order_date: '2026-02-24', hsn_code: '6209', quantity: 1,
      gst_rate: 5, taxable_value: 31429, tax_amount: 1571, invoice_value: 33000, taxable_shipping: 8666,
      customer_state: 'UTTAR PRADESH', cancel_return_date: '2026-03-03', financial_year: 2026, month_number: 3,
    }
  );
  // A sales-return file (by its name) is kept apart from sales.
  assert.equal((await parseGst(gstCsv(GST_ROWS), 'tcs_sales_return.csv')).rows[0].gst_kind, 'return');
  // Twice in one file: a skipped row.
  const twice = await parseGst(gstCsv([...GST_ROWS, GST_ROWS[0]]), 'g.csv');
  assert.equal(twice.rows.length, 3);
  assert.match(twice.bad[0].reason, /twice/);
});

test('a payment file without paid/upcoming in its name: decided by its dates', () => {
  assert.equal(paymentKindFromRows([{ payment_date: '2026-11-30' }], '2026-12-04'), 'paid');
  assert.equal(paymentKindFromRows([{ payment_date: '2026-12-09' }], '2026-12-04'), 'upcoming');
  assert.equal(paymentKindFromRows([{ payment_date: null }], '2026-12-04'), 'upcoming');
});

test("a .zip's .xlsx/.csv files are read; other files are left out", async () => {
  const files = await unzip(await zipOf([['PREVIOUS_PAYMENT_2026.xlsx', await paymentXlsx('2026-11-30')], ['gst/tcs_sales.csv', gstCsv(GST_ROWS)]]));
  assert.deepEqual(files.map((f) => f.name).sort(), ['PREVIOUS_PAYMENT_2026.xlsx', 'tcs_sales.csv']);
});

test('GST totals by rate and state; the state fills in for orders without one', () => {
  const gst = [
    { sub_order_no: 'A_1', gst_kind: 'sale', gst_rate: 5, taxable_value: 30000, tax_amount: 1500, invoice_value: 31500, customer_state: 'KERALA' },
    { sub_order_no: 'B_1', gst_kind: 'sale', gst_rate: 12, taxable_value: 20000, tax_amount: 2400, invoice_value: 22400, customer_state: 'GOA' },
    { sub_order_no: 'A_1', gst_kind: 'return', gst_rate: 5, taxable_value: 30000, tax_amount: 1500, invoice_value: 31500, customer_state: 'KERALA' },
  ];
  const s = gstSummary(gst);
  assert.deepEqual(s.sales, { orders: 2, taxable: 500, tax: 39, invoice: 539 });
  assert.equal(s.returns.orders, 1);
  assert.equal(s.net_tax, 24);
  assert.deepEqual(s.by_rate.map((r) => [r.rate, r.tax]), [[5, 15], [12, 24]]);
  assert.equal(s.by_state[0].state, 'KERALA');
  assert.equal(gstSummary([]), null);
  // An order only in a payment file takes its state from the GST report.
  const [row] = joinOrders([], [{ sub_order_no: 'B_1', live_status: 'DELIVERED', is_paid: true, settlement: 100 }], gst);
  assert.equal(row.state, 'GOA');
});

// ── One upload, end to end, against an in-memory database ──────────────────

// Tables keyed like Postgres' primary keys; a second row with a key fails.
const KEYS = {
  meesho_orders: ['company_id', 'sub_order_no'],
  meesho_order_payments: ['company_id', 'sub_order_no'],
  meesho_ad_charges: ['company_id', 'ad_date', 'campaign_id', 'deduction_date'],
  meesho_gst_sales: ['company_id', 'sub_order_no', 'gst_kind'],
};
const same = (a, b) => (a instanceof Date || b instanceof Date ? +a === +b : a === b);
function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return v.some((w) => matches(row, w));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.some((x) => same(row[k], x));
      if ('not' in v) return !same(row[k], v.not);
    }
    return same(row[k], v);
  });
}
const tables = {};
const uploads = [];
function table(name) {
  const rows = (tables[name] = new Map());
  const keyOf = (r) => KEYS[name].map((k) => (r[k] instanceof Date ? r[k].toISOString() : r[k])).join('|');
  return {
    count: async ({ where }) => [...rows.values()].filter((r) => matches(r, where)).length,
    findMany: async ({ where }) => [...rows.values()].filter((r) => matches(r, where)),
    deleteMany: async ({ where }) => {
      for (const [k, r] of rows) if (matches(r, where)) rows.delete(k);
    },
    createMany: async ({ data }) => {
      for (const r of data) {
        if (rows.has(keyOf(r))) throw new Error(`Unique constraint failed on ${name}: ${keyOf(r)}`);
        rows.set(keyOf(r), r);
      }
    },
  };
}
const db = {
  ...Object.fromEntries(Object.keys(KEYS).map((n) => [n, table(n)])),
  meesho_uploads: { create: async ({ data }) => uploads.push(data) },
  $transaction: async (fn) => fn(db),
  $executeRaw: async () => 0,
};
require.cache[path.resolve(__dirname, '../src/prisma/client.js')] = { exports: db };
const { uploadFiles } = require('../src/modules/sales/channels/meesho/service');

async function allFiles() {
  return [
    // A Meesho payment .zip with the GST report inside too.
    { originalname: 'meesho_downloads.zip', buffer: await zipOf([['PREVIOUS_PAYMENT_2026-11.xlsx', await paymentXlsx('2026-11-30')], ['tcs_sales.csv', gstCsv(GST_ROWS)]]) },
    { originalname: 'Ads_cost.csv', buffer: adsCsv },
    { originalname: 'people.csv', buffer: Buffer.from('name,age\nA,3') },
    { originalname: 'Orders_Nov.csv', buffer: ordersCsv },
  ];
}

test('one upload of all files: each read as the right kind, orders first', async () => {
  const { files } = await uploadFiles(53, 1, await allFiles(), { preview: true });
  assert.deepEqual(
    files.map((f) => [f.file_name, f.kind, f.error ? 'error' : 'ok']),
    [
      ['Orders_Nov.csv', 'orders', 'ok'],
      ['PREVIOUS_PAYMENT_2026-11.xlsx', 'paid', 'ok'],
      ['Ads_cost.csv', 'ads', 'ok'],
      ['tcs_sales.csv', 'gst', 'ok'],
      ['people.csv', null, 'error'],
    ]
  );
  assert.equal(files[1].from_zip, 'meesho_downloads.zip');
  assert.equal(files[3].rows_found, 3);
  assert.match(files[4].error, /Not a Meesho/);
  // A preview saves nothing.
  assert.equal(tables.meesho_orders.size, 0);
  assert.equal(uploads.length, 0);
});

test('saving all files twice: nothing is duplicated', async () => {
  await uploadFiles(53, 1, await allFiles(), { preview: false });
  const sizes = () => Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, t.size]));
  const first = sizes();
  assert.deepEqual(first, { meesho_orders: 1, meesho_order_payments: 1, meesho_ad_charges: 2, meesho_gst_sales: 3 });
  assert.equal(uploads.length, 4); // one per saved file; the bad one isn't

  const { files } = await uploadFiles(53, 1, await allFiles(), { preview: true });
  for (const f of files.filter((x) => !x.error)) assert.equal(f.new_rows, 0, f.file_name);
  await uploadFiles(53, 1, await allFiles(), { preview: false });
  assert.deepEqual(sizes(), first);
});

test('a payment file named neither way is read as paid or upcoming by its dates', async () => {
  const { files } = await uploadFiles(53, 1, [{ originalname: 'payments.xlsx', buffer: await paymentXlsx('2099-01-01') }], { preview: true });
  assert.equal(files[0].kind, 'upcoming');
  assert.match(files[0].warnings[0], /Read as Upcoming from its payment dates/);
});
