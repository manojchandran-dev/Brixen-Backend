const ExcelJS = require('exceljs');
const { ChannelError } = require('../errors');

// Reads the seller's Meesho files into plain rows. Columns are found by
// header name (prefix, case ignored), never by position. Dates stay plain
// YYYY-MM-DD strings, so no timezone can move them a day. Money is kept in
// paise (integers) so totals add up exactly.

const NO_DATA = /^no data is available/i;

const norm = (s) => String(s ?? '').replace(/^﻿/, '').replace(/\s+/g, ' ').trim().toLowerCase();

// An ExcelJS cell value as plain text (rich text, formulas and dates included).
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return String(v.text);
    return '';
  }
  return String(v);
}

// "2026-11-26", "2026-11-26 07:59:29" or (opened in Excel) "11/26/2026"
// -> "2026-11-26"; anything else -> null.
function parseDay(raw) {
  const s = String(raw ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: .*)?$/);
  if (m) return valid(+m[3], +m[1], +m[2]);
  return null;
}

function valid(y, mo, d) {
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// "-24.46" -> -2446 paise; "" -> 0 when [blankIsZero], else null.
function paise(raw, { blankIsZero = true } = {}) {
  const s = String(raw ?? '').replace(/[₹,\s]/g, '');
  if (s === '') return blankIsZero ? 0 : null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : undefined;
}

// Finds each wanted column in [header]: { key: index }. Throws, naming every
// required column that's missing.
function locate(header, columns, what) {
  const names = header.map(norm);
  const at = {};
  const missing = [];
  for (const [key, label, required = true] of columns) {
    const i = names.findIndex((h) => h.startsWith(norm(label)));
    if (i >= 0) at[key] = i;
    else if (required) missing.push(label);
  }
  if (missing.length) {
    throw new ChannelError(`${what} is missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }
  return at;
}

// ── CSV ─────────────────────────────────────────────────────────────────────

// RFC 4180: quoted fields, "" inside quotes, CRLF or LF. UTF-8, BOM stripped.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

async function readWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new ChannelError("This file couldn't be read as an Excel (.xlsx) file");
  }
  return wb;
}

// A worksheet as arrays of cell text (row 1 first).
function sheetRows(ws) {
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const values = ws.getRow(r).values;
    rows.push(Array.from({ length: Math.max(values.length - 1, 0) }, (_, i) => cellText(values[i + 1]).trim()));
  }
  return rows;
}

// ── Orders file ─────────────────────────────────────────────────────────────

const ORDER_COLUMNS = [
  ['status', 'Reason for Credit Entry'],
  ['sub_order_no', 'Sub Order No'],
  ['catalog_id', 'Catalog ID', false],
  ['order_date', 'Order Date'],
  ['order_source', 'Order source'],
  ['customer_state', 'Customer State'],
  ['product_name', 'Product Name'],
  ['sku', 'SKU'],
  ['size', 'Size'],
  ['quantity', 'Quantity'],
  ['listed_price', 'Supplier Listed Price'],
  // Meesho spells it "Commision"; the prefix match doesn't care.
  ['sale_price', 'Supplier Discounted Price'],
  ['packet_id', 'Packet Id', false],
];

// The Orders file (.csv, or .xlsx when saved from Excel) ->
// { rows, bad: [{ row, sub_order_no, reason }] }.
async function parseOrders(buffer, fileName) {
  let table;
  if (/\.xlsx$/i.test(fileName)) {
    const wb = await readWorkbook(buffer);
    const ws = wb.worksheets.find((w) => sheetRows(w).some((r) => r.some((c) => norm(c) === 'sub order no')));
    if (!ws) throw new ChannelError("No 'Sub Order No' column found: is this Meesho's Orders file?");
    table = sheetRows(ws);
  } else {
    table = parseCsv(buffer.toString('utf8'));
  }
  const headerAt = table.findIndex((r) => r.some((c) => norm(c) === 'sub order no'));
  if (headerAt < 0) throw new ChannelError("No 'Sub Order No' column found: is this Meesho's Orders file?");
  const at = locate(table[headerAt], ORDER_COLUMNS, 'The Orders file');

  const rows = [];
  const bad = [];
  const seen = new Set();
  table.slice(headerAt + 1).forEach((r, i) => {
    const line = headerAt + i + 2; // as the seller sees it in Excel
    const get = (k) => (at[k] === undefined ? '' : String(r[at[k]] ?? '').trim());
    const sub = get('sub_order_no');
    if (NO_DATA.test(sub) || r.every((c) => !String(c).trim())) return;
    const fail = (reason) => bad.push({ row: line, sub_order_no: sub || null, reason });
    if (!sub) return fail('Sub Order No is empty');
    if (seen.has(sub)) return fail('Same Sub Order No appears twice in this file');
    const order_date = parseDay(get('order_date'));
    if (!order_date) return fail(`Order Date "${get('order_date')}" isn't a date`);
    const status = get('status').toUpperCase();
    if (!status) return fail('Status (Reason for Credit Entry) is empty');
    const listed = paise(get('listed_price'), { blankIsZero: false });
    const sale = paise(get('sale_price'), { blankIsZero: false });
    if (listed === undefined || sale === undefined) return fail("A price isn't a number");
    const qty = get('quantity') === '' ? 1 : Number(get('quantity'));
    if (!Number.isInteger(qty) || qty < 1) return fail(`Quantity "${get('quantity')}" isn't a whole number`);
    seen.add(sub);
    rows.push({
      sub_order_no: sub,
      order_date,
      status_raw: status,
      is_ad: /^ad/i.test(get('order_source')),
      catalog_id: get('catalog_id') || null,
      customer_state: get('customer_state') || null,
      product_name: get('product_name') || null,
      sku: get('sku') || null,
      size: get('size') || null,
      quantity: qty,
      listed_price: listed,
      sale_price: sale,
      packet_id: get('packet_id') || null,
    });
  });
  return { rows, bad };
}

// ── Payment file (Paid or Upcoming) ─────────────────────────────────────────

const PAYMENT_COLUMNS = [
  ['sub_order_no', 'Sub Order No'],
  ['order_date', 'Order Date'],
  ['product_name', 'Product Name'],
  ['sku', 'Supplier SKU'],
  ['order_source', 'Order source'],
  ['live_status', 'Live Order Status'],
  ['listing_price', 'Listing Price (Incl. taxes)'],
  ['payment_date', 'Payment Date'],
  ['settlement', 'Final Settlement Amount'],
  ['sale_amount', 'Total Sale Amount'],
  ['return_amount', 'Total Sale Return Amount'],
  ['shipping_charge', 'Shipping Charge'],
  ['return_shipping_charge', 'Return Shipping Charge'],
  ['tcs', 'TCS'],
  ['tds', 'TDS', true],
];

const AD_COLUMNS = [
  ['ad_date', 'Deduction Duration'],
  ['deduction_date', 'Deduction Date'],
  ['campaign_id', 'Campaign ID'],
  ['ad_cost', 'Ad Cost'],
  ['credits', 'Credits / Waivers / Discounts'],
  ['cost_after_credits', 'Ad Cost incl. Credits'],
  ['gst', 'GST'],
  ['total_cost', 'Total Ads Cost'],
];

// Exact header names win over prefixes (e.g. "Ad Cost" vs "Ad Cost incl.",
// "TDS" vs "TDS Rate %", "Shipping Charge" vs "Return Shipping Charge").
function locateExact(header, columns, what) {
  const names = header.map(norm);
  const exact = {};
  for (const [key, label] of columns) {
    const i = names.indexOf(norm(label));
    if (i >= 0) exact[key] = i;
  }
  return { ...locate(header, columns.filter(([k]) => exact[k] === undefined), what), ...exact };
}

function sheetNamed(wb, name) {
  return wb.worksheets.find((w) => norm(w.name) === norm(name));
}

// The header row: the first of the top rows whose cells include [firstLabel].
function headerRow(rows, firstLabel) {
  return rows.slice(0, 6).findIndex((r) => r.some((c) => norm(c) === norm(firstLabel)));
}

// A payment workbook -> { orders, ads, bad }. [kind] (paid | upcoming) is
// only used to word errors; the caller marks the rows.
async function parsePayments(buffer) {
  const wb = await readWorkbook(buffer);
  const ws = sheetNamed(wb, 'Order Payments');
  if (!ws) {
    throw new ChannelError("No 'Order Payments' sheet found: upload the .xlsx from Meesho's payment download (unzipped)");
  }
  const table = sheetRows(ws);
  const h = headerRow(table, 'Sub Order No');
  if (h < 0) throw new ChannelError("The 'Order Payments' sheet has no 'Sub Order No' header");
  const at = locateExact(table[h], PAYMENT_COLUMNS, "The 'Order Payments' sheet");

  const orders = [];
  const bad = [];
  const seen = new Set();
  table.slice(h + 1).forEach((r, i) => {
    const line = h + i + 2;
    const get = (k) => String(r[at[k]] ?? '').trim();
    const sub = get('sub_order_no');
    // The formula-letters row under the header, blank and "No data" rows.
    if (!sub || NO_DATA.test(sub)) return;
    const fail = (reason) => bad.push({ row: line, sheet: 'Order Payments', sub_order_no: sub, reason });
    if (seen.has(sub)) return fail('Same Sub Order No appears twice in this file');
    const rawPay = get('payment_date');
    const payment_date = /^unscheduled$/i.test(rawPay) || rawPay === '' ? null : parseDay(rawPay);
    if (payment_date === null && rawPay !== '' && !/^unscheduled$/i.test(rawPay)) {
      return fail(`Payment Date "${rawPay}" isn't a date`);
    }
    const money = {};
    for (const k of ['settlement', 'sale_amount', 'return_amount', 'shipping_charge', 'return_shipping_charge', 'tcs', 'tds']) {
      money[k] = paise(get(k));
      if (money[k] === undefined) return fail(`${k.replace(/_/g, ' ')} "${get(k)}" isn't a number`);
    }
    const listing = paise(get('listing_price'), { blankIsZero: false });
    if (listing === undefined) return fail(`Listing Price "${get('listing_price')}" isn't a number`);
    seen.add(sub);
    orders.push({
      sub_order_no: sub,
      order_date: parseDay(get('order_date')),
      product_name: get('product_name') || null,
      sku: get('sku') || null,
      is_ad: /^ad/i.test(get('order_source')),
      live_status: get('live_status') ? get('live_status').toUpperCase() : null,
      listing_price: listing,
      payment_date,
      ...money,
      // Charges come negative in the file; kept as positive amounts.
      shipping_charge: Math.abs(money.shipping_charge),
      return_shipping_charge: Math.abs(money.return_shipping_charge),
      tcs: Math.abs(money.tcs),
      tds: Math.abs(money.tds),
      return_amount: Math.abs(money.return_amount),
    });
  });

  const ads = [];
  const adSheet = sheetNamed(wb, 'Ads Cost');
  if (adSheet) {
    const adTable = sheetRows(adSheet);
    const ah = headerRow(adTable, 'Deduction Duration');
    if (ah < 0) throw new ChannelError("The 'Ads Cost' sheet has no 'Deduction Duration' header");
    const aat = locateExact(adTable[ah], AD_COLUMNS, "The 'Ads Cost' sheet");
    const seenAd = new Set();
    adTable.slice(ah + 1).forEach((r, i) => {
      const line = ah + i + 2;
      const get = (k) => String(r[aat[k]] ?? '').trim();
      const first = get('ad_date');
      if (!first || NO_DATA.test(first)) return;
      const fail = (reason) => bad.push({ row: line, sheet: 'Ads Cost', reason });
      const ad_date = parseDay(first);
      const deduction_date = parseDay(get('deduction_date'));
      if (!ad_date) return fail(`Deduction Duration "${first}" isn't a date`);
      if (!deduction_date) return fail(`Deduction Date "${get('deduction_date')}" isn't a date`);
      const campaign_id = get('campaign_id');
      if (!campaign_id) return fail('Campaign ID is empty');
      const key = `${ad_date}|${campaign_id}|${deduction_date}`;
      if (seenAd.has(key)) return fail('Same ad day, campaign and deduction date appear twice');
      const money = {};
      for (const k of ['ad_cost', 'credits', 'cost_after_credits', 'gst', 'total_cost']) {
        money[k] = paise(get(k));
        if (money[k] === undefined) return fail(`${k.replace(/_/g, ' ')} "${get(k)}" isn't a number`);
        money[k] = Math.abs(money[k]); // amounts are negative in the file
      }
      seenAd.add(key);
      ads.push({ ad_date, campaign_id, deduction_date, ...money });
    });
  }
  return { orders, ads, bad, hasAdsSheet: Boolean(adSheet) };
}

// What a payment file's name says it is: 'paid', 'upcoming' or null.
function paymentKindFromName(fileName) {
  const n = String(fileName ?? '').toUpperCase();
  if (n.includes('OUTSTANDING_PAYMENT')) return 'upcoming';
  if (n.includes('PREVIOUS_PAYMENT')) return 'paid';
  return null;
}

module.exports = { parseOrders, parsePayments, paymentKindFromName, parseCsv, parseDay };
