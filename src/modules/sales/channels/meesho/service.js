const prisma = require('../../../../prisma/client');
const { ChannelError } = require('../errors');
const {
  parseOrders,
  parsePayments,
  parseAds,
  parseGst,
  detectKind,
  paymentKindFromName,
  paymentKindFromRows,
} = require('./parse');
const { orderKey, adKey, mergeOrders, mergePayments, mergeAds } = require('./merge');
const { buildReport, joinOrders, listOrders } = require('./report');
const { suggestUploads } = require('./suggest');

// Meesho uploads and report for one company. An upload is parsed, then (unless
// it's a preview) merged with what's saved and written in one transaction:
// all of its rows or none.

const PAYMENT_KINDS = ['paid', 'upcoming'];
const KIND_LABEL = {
  orders: 'Orders',
  paid: 'Paid (previous payments)',
  upcoming: 'Upcoming (outstanding payments)',
  ads: 'Ads cost',
  gst: 'GST report',
};

// Money columns (paise in code, Decimal in the database) per table.
const MONEY = {
  orders: ['listed_price', 'sale_price'],
  payments: ['listing_price', 'settlement', 'sale_amount', 'return_amount', 'shipping_charge', 'return_shipping_charge', 'tcs', 'tds'],
  ads: ['ad_cost', 'credits', 'cost_after_credits', 'gst', 'total_cost'],
  gst: ['taxable_value', 'tax_amount', 'invoice_value', 'taxable_shipping'],
};
const DATES = {
  orders: ['order_date'],
  payments: ['order_date', 'payment_date'],
  ads: ['ad_date', 'deduction_date'],
  gst: ['order_date', 'cancel_return_date'],
};

const day = (d) => (d ? d.toISOString().slice(0, 10) : null);
const toDate = (s) => (s ? new Date(`${s}T00:00:00.000Z`) : null);

function fromDb(table, row) {
  const r = { ...row };
  for (const k of MONEY[table]) r[k] = r[k] === null ? null : Math.round(Number(r[k]) * 100);
  for (const k of DATES[table]) r[k] = day(r[k]);
  if ('gst_rate' in r) r.gst_rate = Number(r.gst_rate);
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

// Where clause for saved ad charges with these keys.
const adsWhere = (company_id, ads) => ({
  company_id,
  OR: ads.map((a) => ({ ad_date: toDate(a.ad_date), campaign_id: a.campaign_id, deduction_date: toDate(a.deduction_date) })),
});

// Not-yet-cut charges for the same ad day + campaign as [ads] but another
// deduction date (null when there are no ads).
const movedAdsWhere = (company_id, ads) =>
  ads.length
    ? {
        company_id,
        is_deducted: false,
        OR: ads.map((a) => ({
          ad_date: toDate(a.ad_date),
          campaign_id: a.campaign_id,
          deduction_date: { not: toDate(a.deduction_date) },
        })),
      }
    : null;

// Uploading the same file again never duplicates: each table's key is the
// order no (or the ad charge's date + campaign + deduction date), a key
// repeated inside one file is a skipped row (see parse.js), and a save
// replaces the saved row with that key. The result says how many rows are
// already saved (they're updated) and how many are new, in the preview too.

// POST orders: { file_name, kind, rows_found, already_saved, new_rows,
// bad_rows, saved? }.
async function uploadOrders(company_id, user_id, file, { preview }) {
  const { rows, bad } = await parseOrders(file.buffer, file.originalname);
  const already = rows.length
    ? await prisma.meesho_orders.count({ where: { company_id, sub_order_no: { in: rows.map(orderKey) } } })
    : 0;
  const result = {
    kind: 'orders',
    file_name: file.originalname,
    rows_found: rows.length,
    already_saved: already,
    new_rows: rows.length - already,
    bad_rows: bad,
  };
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
  const [paymentsSaved, adsSaved] = await Promise.all([
    orders.length
      ? prisma.meesho_order_payments.count({ where: { company_id, sub_order_no: { in: orders.map(orderKey) } } })
      : 0,
    ads.length ? prisma.meesho_ad_charges.count({ where: adsWhere(company_id, ads) }) : 0,
  ]);
  const result = {
    kind,
    file_name: file.originalname,
    rows_found: orders.length,
    ads_found: ads.length,
    already_saved: paymentsSaved + adsSaved,
    new_rows: orders.length + ads.length - paymentsSaved - adsSaved,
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
    if (ads.length) await saveAds(tx, company_id, ads, kind);
    await logUpload(tx, company_id, user_id, kind, file.originalname, orders.length + ads.length, bad.length);
  }, TX);
  return { ...result, saved: orders.length + ads.length };
}

// Saves ad charges in a transaction: replaces the saved rows with the same
// keys (never adds a second copy), marked by mergeAds for [kind]. A charge
// not cut yet whose deduction date Meesho has since moved (the same ad day +
// campaign now has another date) is a stale plan: it is removed too.
async function saveAds(tx, company_id, ads, kind) {
  const moved = movedAdsWhere(company_id, ads);
  if (moved) await tx.meesho_ad_charges.deleteMany({ where: moved });
  const where = adsWhere(company_id, ads);
  const saved = await tx.meesho_ad_charges.findMany({ where });
  const existing = new Map(saved.map((r) => fromDb('ads', r)).map((r) => [adKey(r), r]));
  const merged = mergeAds(existing, ads, kind);
  await tx.meesho_ad_charges.deleteMany({ where });
  await tx.meesho_ad_charges.createMany({ data: merged.map((r) => toDb('ads', company_id, r, existing.get(adKey(r)))) });
}

// POST ads: Meesho's Ads cost file (.xlsx or .csv) -> { file_name, kind,
// rows_found (0), ads_found, already_saved, new_rows, bad_rows, warnings,
// saved? }.
async function uploadAds(company_id, user_id, file, { preview }) {
  if (paymentKindFromName(file.originalname)) {
    throw new ChannelError(
      `This is a payment file: upload it in the ${KIND_LABEL[paymentKindFromName(file.originalname)]} card ` +
        '(its ad charges are read from there too).',
      409
    );
  }
  const { ads, bad, isPaymentFile } = await parseAds(file.buffer, file.originalname);
  const already = ads.length ? await prisma.meesho_ad_charges.count({ where: adsWhere(company_id, ads) }) : 0;
  const result = {
    kind: 'ads',
    file_name: file.originalname,
    rows_found: 0,
    ads_found: ads.length,
    already_saved: already,
    new_rows: ads.length - already,
    bad_rows: bad,
    warnings: isPaymentFile
      ? ['This looks like a payment file: only its ad charges are read here. Use the Paid or Upcoming card to read its payments.']
      : [],
  };
  if (preview) return result;
  if (!ads.length) throw new ChannelError('No ad charges to save in this file');
  await prisma.$transaction(async (tx) => {
    await lock(tx, company_id);
    await saveAds(tx, company_id, ads, 'ads');
    await logUpload(tx, company_id, user_id, 'ads', file.originalname, ads.length, bad.length);
  }, TX);
  return { ...result, saved: ads.length };
}

// POST gst (via files): Meesho's GST report -> { file_name, kind, rows_found,
// already_saved, new_rows, bad_rows, warnings, saved? }. Keyed by sub-order
// and sale/return, so the same file again updates instead of duplicating.
async function uploadGst(company_id, user_id, file, { preview }) {
  const { rows, bad } = await parseGst(file.buffer, file.originalname);
  const gst_kind = rows[0]?.gst_kind ?? 'sale';
  const where = { company_id, gst_kind, sub_order_no: { in: rows.map((r) => r.sub_order_no) } };
  const already = rows.length ? await prisma.meesho_gst_sales.count({ where }) : 0;
  const result = {
    kind: 'gst',
    file_name: file.originalname,
    rows_found: rows.length,
    already_saved: already,
    new_rows: rows.length - already,
    bad_rows: bad,
    warnings: gst_kind === 'return' ? ['Read as GST sales returns (the file name says return).'] : [],
  };
  if (preview) return result;
  if (!rows.length) throw new ChannelError('No GST rows to save in this file');
  await prisma.$transaction(async (tx) => {
    await lock(tx, company_id);
    const saved = await tx.meesho_gst_sales.findMany({ where });
    const existing = new Map(saved.map((r) => [r.sub_order_no, r]));
    await tx.meesho_gst_sales.deleteMany({ where });
    await tx.meesho_gst_sales.createMany({
      data: rows.map((r) => toDb('gst', company_id, r, existing.get(r.sub_order_no))),
    });
    await logUpload(tx, company_id, user_id, 'gst', file.originalname, rows.length, bad.length);
  }, TX);
  return { ...result, saved: rows.length };
}

// Saved in this order, so payments land on orders that are already there.
const KIND_ORDER = ['orders', 'paid', 'upcoming', 'ads', 'gst'];

// POST files: any of the seller's Meesho files at once -- the Orders CSV,
// payment files, the Ads cost file, the GST report (.xlsx or .csv only; a
// .zip is refused: upload the files inside it). Each file's kind comes from
// its contents; a payment file is paid or upcoming by its name, or by its
// payment dates. -> { files: [result or { file_name, error }] }, one per file.
async function uploadFiles(company_id, user_id, files, { preview }) {
  const list = files.map((f) =>
    /\.(xlsx|csv)$/i.test(f.originalname)
      ? { originalname: f.originalname, buffer: f.buffer }
      : {
          originalname: f.originalname,
          error: /\.zip$/i.test(f.originalname)
            ? 'Zip files are not accepted: open it and upload the .xlsx or .csv files inside.'
            : 'Only .xlsx or .csv files can be uploaded.',
        }
  );

  // Each file's kind; errors are kept per file.
  const jobs = [];
  for (const f of list) {
    const base = { file_name: f.originalname };
    if (f.error) {
      jobs.push({ base, error: f.error });
      continue;
    }
    const found = await detectKind(f.buffer, f.originalname);
    if (!found) {
      jobs.push({ base, error: "Not a Meesho Orders, payment, Ads cost or GST file (or it's not .csv / .xlsx)" });
      continue;
    }
    let kind = found;
    let inferred = false;
    if (found === 'payments') {
      kind = paymentKindFromName(f.originalname);
      if (!kind) {
        try {
          kind = paymentKindFromRows((await parsePayments(f.buffer)).orders);
          inferred = true;
        } catch (e) {
          jobs.push({ base, error: e.message });
          continue;
        }
      }
    }
    jobs.push({ base, file: f, kind, inferred });
  }
  // Files that can't be read go last.
  const rank = (j) => (j.error ? KIND_ORDER.length : KIND_ORDER.indexOf(j.kind));
  jobs.sort((a, b) => rank(a) - rank(b));

  const results = [];
  for (const j of jobs) {
    if (j.error) {
      results.push({ ...j.base, kind: null, error: j.error });
      continue;
    }
    try {
      const run = {
        orders: () => uploadOrders(company_id, user_id, j.file, { preview }),
        paid: () => uploadPayments(company_id, user_id, j.file, { kind: 'paid', preview }),
        upcoming: () => uploadPayments(company_id, user_id, j.file, { kind: 'upcoming', preview }),
        ads: () => uploadAds(company_id, user_id, j.file, { preview }),
        gst: () => uploadGst(company_id, user_id, j.file, { preview }),
      }[j.kind];
      const r = await run();
      if (j.inferred) {
        // The kind was picked from the dates: say so instead of "check the card".
        r.warnings = [
          `Read as ${j.kind === 'paid' ? 'Paid' : 'Upcoming'} from its payment dates (the file name doesn't say).`,
          ...(r.warnings ?? []).filter((w) => !w.startsWith("The file name doesn't say")),
        ];
      }
      results.push({ ...j.base, ...r, kind: j.kind });
    } catch (e) {
      if (!(e instanceof ChannelError)) console.error('meesho upload', j.base.file_name, e);
      results.push({
        ...j.base,
        kind: j.kind,
        error: e instanceof ChannelError ? e.message : "Couldn't save this file. Please try again.",
      });
    }
  }
  return { files: results };
}

async function report(company_id, query = {}) {
  const [orders, payments, ads, gst] = await Promise.all([
    prisma.meesho_orders.findMany({ where: { company_id } }),
    prisma.meesho_order_payments.findMany({ where: { company_id } }),
    prisma.meesho_ad_charges.findMany({ where: { company_id } }),
    prisma.meesho_gst_sales.findMany({ where: { company_id } }),
  ]);
  return buildReport({
    orders: orders.map((r) => fromDb('orders', r)),
    payments: payments.map((r) => fromDb('payments', r)),
    ads: ads.map((r) => fromDb('ads', r)),
    gst: gst.map((r) => fromDb('gst', r)),
    from: query.from,
    to: query.to,
  });
}

// Every order joined with its payment row (see joinOrders), reading only
// the columns the order list and the expenses need.
async function joinedRows(company_id) {
  const [o, p, g] = await Promise.all([
    prisma.meesho_orders.findMany({
      where: { company_id },
      select: {
        sub_order_no: true, order_date: true, product_name: true, sku: true, size: true, quantity: true,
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
    // For the customer state of orders not in an Orders file.
    prisma.meesho_gst_sales.findMany({
      where: { company_id, gst_kind: 'sale', customer_state: { not: null } },
      select: { sub_order_no: true, customer_state: true, gst_kind: true },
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
  return joinOrders(
    o.map((r) => dates(money({ ...r }, ['sale_price']), ['order_date'])),
    p.map((r) => dates(money({ ...r }, ['settlement', 'listing_price', 'return_shipping_charge']), ['order_date', 'payment_date'])),
    g
  );
}

// One page of the order list (see listOrders for the query). Only orders and
// payments are read (no ads); the app gets 10 orders a time instead of all
// of them.
async function orders(company_id, query) {
  return listOrders(await joinedRows(company_id), query);
}

// Ad charges for the expenses: the day the ad ran and its cost (paise).
async function adCosts(company_id) {
  const ads = await prisma.meesho_ad_charges.findMany({
    where: { company_id },
    select: { ad_date: true, total_cost: true },
  });
  return ads.map((a) => ({ ad_date: day(a.ad_date), total_cost: Math.round(Number(a.total_cost) * 100) }));
}

// The last upload of each kind: { orders, paid, upcoming, ads, gst } (null if never).
async function lastUploads(company_id) {
  const entries = await Promise.all(
    KIND_ORDER.map(async (kind) => {
      const u = await prisma.meesho_uploads.findFirst({ where: { company_id, kind }, orderBy: { uploaded_at: 'desc' } });
      return [
        kind,
        u && { file_name: u.file_name, rows_saved: u.rows_saved, rows_skipped: u.rows_skipped, uploaded_at: u.uploaded_at },
      ];
    })
  );
  return Object.fromEntries(entries);
}

// What to upload next (see suggest.js). today: the app's own date
// (YYYY-MM-DD); the server's UTC date if missing.
async function suggestions(company_id, today) {
  const [orders, payments, ads, gst, uploads] = await Promise.all([
    prisma.meesho_orders.findMany({
      where: { company_id },
      select: { sub_order_no: true, order_date: true, status_raw: true, is_ad: true, sale_price: true },
    }),
    prisma.meesho_order_payments.findMany({
      where: { company_id },
      select: { sub_order_no: true, order_date: true, live_status: true, is_ad: true, is_paid: true, payment_date: true },
    }),
    prisma.meesho_ad_charges.findMany({
      where: { company_id },
      select: { ad_date: true, deduction_date: true, is_deducted: true },
    }),
    prisma.meesho_gst_sales.findMany({
      where: { company_id },
      select: { order_date: true, gst_kind: true },
    }),
    lastUploads(company_id),
  ]);
  const dates = (r) => {
    for (const k of ['order_date', 'payment_date', 'ad_date', 'deduction_date']) if (k in r) r[k] = day(r[k]);
    return r;
  };
  return suggestUploads({
    orders: orders.map((r) => dates({ ...r, sale_price: 0 })),
    payments: payments.map((r) => dates({ ...r })),
    ads: ads.map((r) => dates({ ...r })),
    gst: gst.map((r) => dates({ ...r })),
    uploads,
    // All of them: the app groups them by file.
    limit: 50,
    today: /^\d{4}-\d{2}-\d{2}$/.test(today ?? '') ? today : new Date().toISOString().slice(0, 10),
  });
}

module.exports = {
  joinedRows,
  adCosts,
  suggestions,
  uploadOrders,
  uploadPayments,
  uploadAds,
  uploadGst,
  uploadFiles,
  report,
  orders,
  lastUploads,
  fromDb,
  toDb,
};
