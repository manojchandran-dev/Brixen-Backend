const prisma = require('../../../../prisma/client');
const { ChannelError } = require('../errors');
const { parseOrders, parsePayments, paymentKindFromName } = require('./parse');
const { orderKey, adKey, mergeOrders, mergePayments, mergeAds } = require('./merge');
const { buildReport, joinOrders, listOrders } = require('./report');

// Meesho uploads and report for one company. An upload is parsed, then (unless
// it's a preview) merged with what's saved and written in one transaction:
// all of its rows or none.

const PAYMENT_KINDS = ['paid', 'upcoming'];
const KIND_LABEL = { orders: 'Orders', paid: 'Paid (previous payments)', upcoming: 'Upcoming (outstanding payments)' };

// Money columns (paise in code, Decimal in the database) per table.
const MONEY = {
  orders: ['listed_price', 'sale_price'],
  payments: ['listing_price', 'settlement', 'sale_amount', 'return_amount', 'shipping_charge', 'return_shipping_charge', 'tcs', 'tds'],
  ads: ['ad_cost', 'credits', 'cost_after_credits', 'gst', 'total_cost'],
};
const DATES = {
  orders: ['order_date'],
  payments: ['order_date', 'payment_date'],
  ads: ['ad_date', 'deduction_date'],
};

const day = (d) => (d ? d.toISOString().slice(0, 10) : null);
const toDate = (s) => (s ? new Date(`${s}T00:00:00.000Z`) : null);

function fromDb(table, row) {
  const r = { ...row };
  for (const k of MONEY[table]) r[k] = r[k] === null ? null : Math.round(Number(r[k]) * 100);
  for (const k of DATES[table]) r[k] = day(r[k]);
  return r;
}

function toDb(table, company_id, row, prev) {
  const r = { ...row, company_id, created_at: prev?.created_at ?? new Date(), updated_at: new Date() };
  for (const k of MONEY[table]) r[k] = r[k] === null || r[k] === undefined ? (k.endsWith('price') ? null : 0) : (r[k] / 100).toFixed(2);
  for (const k of DATES[table]) r[k] = toDate(r[k]);
  return r;
}

// Serialises uploads per company, so two at once can't interleave.
const lock = (tx, company_id) => tx.$executeRaw`SELECT pg_advisory_xact_lock(7420031, ${company_id}::int)`;

const TX = { timeout: 30_000, maxWait: 10_000 };

async function logUpload(tx, company_id, user_id, kind, file_name, rows_saved, rows_skipped) {
  await tx.meesho_uploads.create({
    data: { company_id, kind, file_name: String(file_name).slice(0, 255), rows_saved, rows_skipped, uploaded_by: user_id ?? null },
  });
}

// POST orders: { file_name, kind, rows_found, bad_rows, saved? }.
async function uploadOrders(company_id, user_id, file, { preview }) {
  const { rows, bad } = await parseOrders(file.buffer, file.originalname);
  const result = { kind: 'orders', file_name: file.originalname, rows_found: rows.length, bad_rows: bad };
  if (preview) return result;
  if (!rows.length) throw new ChannelError('No orders to save in this file');

  await prisma.$transaction(async (tx) => {
    await lock(tx, company_id);
    const keys = rows.map(orderKey);
    const saved = await tx.meesho_orders.findMany({ where: { company_id, sub_order_no: { in: keys } } });
    const existing = new Map(saved.map((r) => [orderKey(r), fromDb('orders', r)]));
    const merged = mergeOrders(existing, rows);
    await tx.meesho_orders.deleteMany({ where: { company_id, sub_order_no: { in: keys } } });
    await tx.meesho_orders.createMany({ data: merged.map((r) => toDb('orders', company_id, r, existing.get(orderKey(r)))) });
    await logUpload(tx, company_id, user_id, 'orders', file.originalname, rows.length, bad.length);
  }, TX);
  return { ...result, saved: rows.length };
}

// POST payments?kind=paid|upcoming: { file_name, kind, rows_found, ads_found,
// bad_rows, saved? }.
async function uploadPayments(company_id, user_id, file, { kind, preview }) {
  if (!PAYMENT_KINDS.includes(kind)) throw new ChannelError('kind must be paid or upcoming');
  if (!/\.xlsx$/i.test(file.originalname)) {
    throw new ChannelError('Payment files are .xlsx: unzip the file Meesho downloads and upload the .xlsx inside');
  }
  // The wrong file in the wrong card: say so, save nothing.
  const named = paymentKindFromName(file.originalname);
  if (named && named !== kind) {
    throw new ChannelError(
      `This is ${named === 'paid' ? 'a PREVIOUS_PAYMENT (paid)' : 'an OUTSTANDING_PAYMENT (upcoming)'} file, but you used the ` +
        `${KIND_LABEL[kind]} card. Upload it in the ${KIND_LABEL[named]} card instead.`,
      409
    );
  }
  const { orders, ads, bad, hasAdsSheet } = await parsePayments(file.buffer);
  const result = {
    kind,
    file_name: file.originalname,
    rows_found: orders.length,
    ads_found: ads.length,
    bad_rows: bad,
    warnings: [
      ...(named ? [] : [`The file name doesn't say PREVIOUS_PAYMENT or OUTSTANDING_PAYMENT; check it's the ${KIND_LABEL[kind]} file.`]),
      ...(hasAdsSheet ? [] : ["No 'Ads Cost' sheet: ad charges weren't read."]),
    ],
  };
  if (preview) return result;
  if (!orders.length && !ads.length) throw new ChannelError('No payments or ad charges to save in this file');

  await prisma.$transaction(async (tx) => {
    await lock(tx, company_id);
    if (orders.length) {
      const keys = orders.map(orderKey);
      const saved = await tx.meesho_order_payments.findMany({ where: { company_id, sub_order_no: { in: keys } } });
      const existing = new Map(saved.map((r) => [orderKey(r), fromDb('payments', r)]));
      const merged = mergePayments(existing, orders, kind);
      await tx.meesho_order_payments.deleteMany({ where: { company_id, sub_order_no: { in: keys } } });
      await tx.meesho_order_payments.createMany({
        data: merged.map((r) => toDb('payments', company_id, r, existing.get(orderKey(r)))),
      });
    }
    if (ads.length) {
      const where = {
        company_id,
        OR: ads.map((a) => ({ ad_date: toDate(a.ad_date), campaign_id: a.campaign_id, deduction_date: toDate(a.deduction_date) })),
      };
      const saved = await tx.meesho_ad_charges.findMany({ where });
      const existing = new Map(saved.map((r) => fromDb('ads', r)).map((r) => [adKey(r), r]));
      const merged = mergeAds(existing, ads, kind);
      await tx.meesho_ad_charges.deleteMany({ where });
      await tx.meesho_ad_charges.createMany({ data: merged.map((r) => toDb('ads', company_id, r, existing.get(adKey(r)))) });
    }
    await logUpload(tx, company_id, user_id, kind, file.originalname, orders.length + ads.length, bad.length);
  }, TX);
  return { ...result, saved: orders.length + ads.length };
}

async function report(company_id) {
  const [orders, payments, ads] = await Promise.all([
    prisma.meesho_orders.findMany({ where: { company_id } }),
    prisma.meesho_order_payments.findMany({ where: { company_id } }),
    prisma.meesho_ad_charges.findMany({ where: { company_id } }),
  ]);
  return buildReport({
    orders: orders.map((r) => fromDb('orders', r)),
    payments: payments.map((r) => fromDb('payments', r)),
    ads: ads.map((r) => fromDb('ads', r)),
  });
}

// One page of the order list (see listOrders for the query). Only orders and
// payments are read (no ads), and only the columns the list needs; the app
// gets 10 orders a time instead of all of them.
async function orders(company_id, query) {
  const [o, p] = await Promise.all([
    prisma.meesho_orders.findMany({
      where: { company_id },
      select: {
        sub_order_no: true, order_date: true, product_name: true, sku: true, size: true,
        customer_state: true, is_ad: true, sale_price: true, status_raw: true,
      },
    }),
    prisma.meesho_order_payments.findMany({
      where: { company_id },
      select: {
        sub_order_no: true, order_date: true, product_name: true, sku: true, is_ad: true,
        live_status: true, is_paid: true, payment_date: true, settlement: true,
        listing_price: true, return_shipping_charge: true,
      },
    }),
  ]);
  const money = (r, keys) => {
    for (const k of keys) if (k in r) r[k] = r[k] === null ? null : Math.round(Number(r[k]) * 100);
    return r;
  };
  const dates = (r, keys) => {
    for (const k of keys) if (k in r) r[k] = day(r[k]);
    return r;
  };
  return listOrders(
    joinOrders(
      o.map((r) => dates(money({ ...r }, ['sale_price']), ['order_date'])),
      p.map((r) => dates(money({ ...r }, ['settlement', 'listing_price', 'return_shipping_charge']), ['order_date', 'payment_date']))
    ),
    query
  );
}

// The last upload of each kind: { orders, paid, upcoming } (null if never).
async function lastUploads(company_id) {
  const entries = await Promise.all(
    ['orders', ...PAYMENT_KINDS].map(async (kind) => {
      const u = await prisma.meesho_uploads.findFirst({ where: { company_id, kind }, orderBy: { uploaded_at: 'desc' } });
      return [
        kind,
        u && { file_name: u.file_name, rows_saved: u.rows_saved, rows_skipped: u.rows_skipped, uploaded_at: u.uploaded_at },
      ];
    })
  );
  return Object.fromEntries(entries);
}

module.exports = { uploadOrders, uploadPayments, report, orders, lastUploads, fromDb, toDb };
