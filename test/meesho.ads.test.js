// Meesho's Ads cost file (its own upload card): .csv or .xlsx, read like the
// payment workbook's 'Ads Cost' sheet, saved without duplicates.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ExcelJS = require('exceljs');
const { parseAds, parsePayments } = require('../src/modules/sales/channels/meesho/parse');
const { mergeAds, adKey } = require('../src/modules/sales/channels/meesho/merge');

// As in the seller's file: amounts negative, a formula-letters row under the header.
const HEADER = [
  'Deduction Duration', 'Deduction Date', 'Campaign ID', 'Ad Cost', 'Credits / Waivers / Discounts',
  'Ad Cost incl. Credits/Waivers/Discounts', 'GST', 'Total Ads Cost',
];
const LETTERS = ['', '', '', 'A', 'B', '(A + B)', '', ''];
const ROWS = [
  ['2026-11-23', '2026-11-25', '28175855', '43.54', '0', '-43.54', '-7.84', '-51.38'],
  ['2026-11-22', '2026-11-25', '28175855', '18.36', '0', '-18.36', '-3.3', '-21.66'],
  ['2026-11-26', '2026-11-30', '28175855', '26.92', '0', '-26.92', '-4.85', '-31.77'],
];
const csv = (rows = ROWS) => Buffer.from([HEADER, LETTERS, ...rows].map((r) => r.join(',')).join('\n'));

async function xlsx({ sheet = 'Ads Cost', twoLineHeader = false, withPayments = false } = {}) {
  const wb = new ExcelJS.Workbook();
  if (withPayments) wb.addWorksheet('Order Payments').addRow(['Sub Order No']);
  const ws = wb.addWorksheet(sheet);
  // Two-line headers: "Ad Cost\nA" in one cell.
  ws.addRow(twoLineHeader ? HEADER.map((h, i) => (LETTERS[i] ? `${h}\n${LETTERS[i]}` : h)) : HEADER);
  if (!twoLineHeader) ws.addRow(LETTERS);
  for (const r of ROWS) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('the Ads cost file as .csv: 3 charges, amounts positive', async () => {
  const { ads, bad } = await parseAds(csv(), 'Ads_cost.csv');
  assert.deepEqual(bad, []);
  assert.equal(ads.length, 3);
  assert.deepEqual(ads[0], {
    ad_date: '2026-11-23', campaign_id: '28175855', deduction_date: '2026-11-25',
    ad_cost: 4354, credits: 0, cost_after_credits: 4354, gst: 784, total_cost: 5138,
  });
});

test('the Ads cost file as .xlsx, any sheet name, two-line headers too', async () => {
  for (const opts of [{}, { sheet: 'Sheet1' }, { twoLineHeader: true }]) {
    const { ads, bad, isPaymentFile } = await parseAds(await xlsx(opts), 'Ads_cost.xlsx');
    assert.deepEqual(bad, [], JSON.stringify(opts));
    assert.equal(ads.length, 3);
    assert.equal(ads[2].total_cost, 3177);
    assert.equal(isPaymentFile, false);
  }
});

test('the same ad day + campaign + deduction date twice: separate charges, added up', async () => {
  // As in Meesho's August file: 8 Aug listed as 1.04 and again as 135.58,
  // both cut on 27 Aug (the payment shows the sum).
  const { ads, bad } = await parseAds(
    csv([
      ['2026-08-08', '2026-08-27', '24750513', '0.88', '0', '-0.88', '-0.16', '-1.04'],
      ['2026-08-08', '2026-08-27', '24750513', '114.9', '0', '-114.9', '-20.68', '-135.58'],
    ]),
    'Ads.csv'
  );
  assert.deepEqual(bad, []);
  assert.equal(ads.length, 1);
  assert.equal(ads[0].total_cost, 13662);
  assert.equal(ads[0].ad_cost, 11578);
  assert.equal(ads[0].gst, 2084);
});

test('not an Ads cost file / in the wrong card: clear errors', async () => {
  await assert.rejects(parseAds(Buffer.from('a,b\n1,2'), 'x.csv'), /Ads cost file/);
  // An Ads cost file in a payment card points to the Ads cost card.
  await assert.rejects(parsePayments(await xlsx()), /Ads cost card/);
  // A payment workbook in the Ads cost card is flagged.
  assert.equal((await parseAds(await xlsx({ withPayments: true }), 'p.xlsx')).isPaymentFile, true);
});

test('deducted once the deduction date has come, or a Paid file said so', () => {
  const [past, future] = mergeAds(
    new Map(),
    [
      { ad_date: '2026-11-23', campaign_id: 'c', deduction_date: '2026-11-25', total_cost: 100 },
      { ad_date: '2026-12-03', campaign_id: 'c', deduction_date: '2026-12-09', total_cost: 100 },
    ],
    'ads',
    '2026-12-04'
  );
  assert.equal(past.is_deducted, true);
  assert.equal(future.is_deducted, false);
  const paid = { ad_date: '2026-12-03', campaign_id: 'c', deduction_date: '2026-12-09', total_cost: 90, is_deducted: true };
  const [kept] = mergeAds(new Map([[adKey(paid), paid]]), [{ ...paid, is_deducted: undefined, total_cost: 100 }], 'ads', '2026-12-04');
  assert.equal(kept.is_deducted, true);
  assert.equal(kept.total_cost, 100);
});

test('the same Ads cost file twice: 3 charges saved, not 6', async () => {
  // The real upload code against an in-memory table keyed like Postgres'.
  const rows = new Map();
  const k = (r) => [r.company_id, r.ad_date.toISOString().slice(0, 10), r.campaign_id, r.deduction_date.toISOString().slice(0, 10)].join('|');
  const sameDate = (cond, d) => (cond && cond.not ? +cond.not !== +d : +cond === +d);
  const matches = (where) => (r) =>
    r.company_id === where.company_id &&
    (where.is_deducted === undefined || r.is_deducted === where.is_deducted) &&
    where.OR.some((o) => o.campaign_id === r.campaign_id && +o.ad_date === +r.ad_date && sameDate(o.deduction_date, r.deduction_date));
  const db = {
    meesho_ad_charges: {
      count: async ({ where }) => [...rows.values()].filter(matches(where)).length,
      findMany: async ({ where }) => [...rows.values()].filter(matches(where)),
      deleteMany: async ({ where }) => {
        for (const [key, r] of rows) if (matches(where)(r)) rows.delete(key);
      },
      createMany: async ({ data }) => {
        for (const r of data) {
          if (rows.has(k(r))) throw new Error(`Unique constraint failed: ${k(r)}`);
          rows.set(k(r), r);
        }
      },
    },
    meesho_uploads: { create: async () => {} },
    $transaction: async (fn) => fn(db),
    $executeRaw: async () => 0,
  };
  const clientPath = path.resolve(__dirname, '../src/prisma/client.js');
  const servicePath = path.resolve(__dirname, '../src/modules/sales/channels/meesho/service.js');
  delete require.cache[servicePath];
  require.cache[clientPath] = { exports: db };
  const { uploadAds } = require(servicePath);

  const file = { originalname: 'Ads_cost_Nov.csv', buffer: csv() };
  const first = await uploadAds(53, 1, file, { preview: true });
  assert.equal(first.ads_found, 3);
  assert.equal(first.new_rows, 3);
  await uploadAds(53, 1, file, { preview: false });
  const again = await uploadAds(53, 1, file, { preview: true });
  assert.equal(again.already_saved, 3);
  assert.equal(again.new_rows, 0);
  await uploadAds(53, 1, file, { preview: false });
  assert.equal(rows.size, 3);
  // Meesho moves a charge not cut yet to another date: the old plan goes.
  const plan = (deduction) => ({
    originalname: 'Ads_cost_Dec.csv',
    buffer: csv([['2026-12-02', deduction, '99', '48.82', '0', '-48.82', '-8.79', '-57.61']]),
  });
  await uploadAds(53, 1, plan('2099-12-04'), { preview: false });
  assert.equal(rows.size, 4);
  await uploadAds(53, 1, plan('2099-12-07'), { preview: false });
  assert.equal(rows.size, 4);
  const dec = [...rows.values()].filter((r) => r.campaign_id === '99');
  assert.deepEqual(dec.map((r) => r.deduction_date.toISOString().slice(0, 10)), ['2099-12-07']);
  // A charge already cut is never removed that way.
  await uploadAds(53, 1, { ...file, buffer: csv([['2026-11-23', '2026-11-28', '28175855', '1', '0', '-1', '0', '-1']]) }, { preview: false });
  assert.equal(rows.size, 5);
  // A payment file in this card is refused, before saving.
  await assert.rejects(uploadAds(53, 1, { originalname: 'PREVIOUS_PAYMENT_x.xlsx', buffer: Buffer.from('') }, { preview: true }), /Paid/);
});
