// The Meesho report, built from the saved rows (pure: rows in, report out).
// Money is in paise inside and rupees (2 decimals) in the result; dates are
// YYYY-MM-DD strings.

const STATUS = {
  DELIVERED: 'Delivered',
  SHIPPED: 'Shipped',
  READY_TO_SHIP: 'Shipped',
  CANCELLED: 'Cancelled',
  RTO: 'RTO',
  RTO_COMPLETE: 'RTO',
  RTO_INITIATED: 'RTO',
  // Delivered, then sent back by the customer (RTO never reached them).
  RETURN: 'Returned',
  RETURNED: 'Returned',
  CUSTOMER_RETURN: 'Returned',
  RETURN_INITIATED: 'Returned',
  RETURN_COMPLETE: 'Returned',
};

// A raw Meesho status -> Delivered / Shipped / Cancelled / RTO / Returned, or
// "Needs check" for anything not known (shown, never guessed).
function statusOf(raw) {
  if (!raw) return 'Needs check';
  return STATUS[String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_')] ?? 'Needs check';
}

// Paid, Scheduled and After delivery are money Meesho owes for the order.
const MONEY_PAYMENTS = new Set(['Paid', 'Scheduled', 'After delivery']);

function paymentOf(status, pay) {
  if (status === 'Cancelled') return 'Not applicable';
  if (status === 'RTO') return 'Returned (₹0)';
  if (!pay) return 'Waiting for payment file';
  if (pay.is_paid) return 'Paid';
  if (pay.payment_date) return 'Scheduled';
  return 'After delivery';
}

const rs = (p) => Math.round(p) / 100;
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);

// One row per order: the Orders file and the payment file joined (either may
// be missing -- a new order can show in a payment file first). [gst] rows
// fill in the customer state when the Orders file isn't there.
function joinOrders(orders, payments, gst = []) {
  const gstState = new Map();
  for (const g of gst) if (g.customer_state && g.gst_kind !== 'return') gstState.set(g.sub_order_no, g.customer_state);
  const byNo = new Map();
  for (const o of orders) byNo.set(o.sub_order_no, { o });
  for (const p of payments) byNo.set(p.sub_order_no, { ...byNo.get(p.sub_order_no), p });
  const rows = [...byNo.entries()].map(([sub_order_no, { o, p }]) => {
    // The payment file's live status is fresher than the Orders file.
    const status = statusOf(p?.live_status ?? o?.status_raw);
    const payment = paymentOf(status, p);
    const sale = o?.sale_price ?? p?.listing_price ?? 0;
    return {
      sub_order_no,
      date: o?.order_date ?? p?.order_date ?? null,
      product: o?.product_name ?? p?.product_name ?? null,
      sku: o?.sku ?? p?.sku ?? null,
      size: o?.size ?? null,
      // Pieces in the order (only in the Orders file).
      quantity: o?.quantity || 1,
      state: o?.customer_state ?? gstState.get(sub_order_no) ?? null,
      is_ad: Boolean(o?.is_ad || p?.is_ad),
      sale_price: sale,
      status,
      payment,
      payment_date: p?.payment_date ?? null,
      meesho_pays: p ? p.settlement : null,
      rto_lost_sale: status === 'RTO' ? sale : 0,
      rto_charge: status === 'RTO' && p ? p.return_shipping_charge : 0,
      // Size and customer state are only in the Orders file.
      in_orders_file: Boolean(o),
    };
  });
  // One name per product (SKU), the clean spelling.
  const names = new Map();
  for (const r of rows) {
    const k = productKey(r);
    if (!names.has(k)) names.set(k, []);
    names.get(k).push(r);
  }
  for (const list of names.values()) {
    const name = productName(list);
    for (const r of list) if (name) r.product = name;
  }
  return rows;
}

// The GST report: tax on sales and returns, by GST rate and by state; null
// when no GST file is uploaded.
function gstSummary(gst) {
  if (!gst.length) return null;
  const sales = gst.filter((g) => g.gst_kind !== 'return');
  const returns = gst.filter((g) => g.gst_kind === 'return');
  const totals = (list) => ({
    orders: list.length,
    taxable: rs(sum(list, (g) => g.taxable_value)),
    tax: rs(sum(list, (g) => g.tax_amount)),
    invoice: rs(sum(list, (g) => g.invoice_value)),
  });
  const group = (list, keyOf) => {
    const m = new Map();
    for (const g of list) {
      const k = keyOf(g);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(g);
    }
    return [...m.entries()];
  };
  return {
    sales: totals(sales),
    returns: totals(returns),
    net_taxable: rs(sum(sales, (g) => g.taxable_value) - sum(returns, (g) => g.taxable_value)),
    net_tax: rs(sum(sales, (g) => g.tax_amount) - sum(returns, (g) => g.tax_amount)),
    by_rate: group(sales, (g) => g.gst_rate)
      .map(([rate, list]) => ({ rate, orders: list.length, taxable: rs(sum(list, (g) => g.taxable_value)), tax: rs(sum(list, (g) => g.tax_amount)) }))
      .sort((a, b) => a.rate - b.rate),
    by_state: group(sales, (g) => g.customer_state ?? 'Unknown')
      .map(([state, list]) => ({ state, orders: list.length, taxable: rs(sum(list, (g) => g.taxable_value)), tax: rs(sum(list, (g) => g.tax_amount)) }))
      .sort((a, b) => b.taxable - a.taxable || a.state.localeCompare(b.state))
      .slice(0, 8),
  };
}

// from / to (YYYY-MM-DD, optional): only orders placed in those days (and
// their payments), and ads for those days, as in the channel expenses.
const ymd = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? '') ? v : null);

function buildReport({ orders = [], payments = [], ads = [], gst = [], today = new Date().toISOString().slice(0, 10), from = null, to = null }) {
  from = ymd(from);
  to = ymd(to);
  const inRange = (d) => (!from || (d && d >= from)) && (!to || (d && d <= to));
  const ranged = Boolean(from || to);
  let rows = joinOrders(orders, payments, gst);
  if (ranged) {
    rows = rows.filter((r) => inRange(r.date));
    const picked = new Set(rows.map((r) => r.sub_order_no));
    payments = payments.filter((p) => picked.has(p.sub_order_no));
    gst = gst.filter((g) => picked.has(g.sub_order_no));
    ads = ads.filter((a) => inRange(a.ad_date));
  }
  rows = rows.sort(
    (a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.sub_order_no.localeCompare(b.sub_order_no)
  );
  const count = (s) => rows.filter((r) => r.status === s).length;
  const delivered = count('Delivered');
  const shipped = count('Shipped');
  const adsTotal = sum(ads, (a) => a.total_cost);
  const moneyRows = rows.filter((r) => MONEY_PAYMENTS.has(r.payment));
  const orderMoney = sum(moneyRows, (r) => r.meesho_pays ?? 0);
  const afterDelivery = sum(
    rows.filter((r) => r.payment === 'After delivery'),
    (r) => r.meesho_pays ?? 0
  );

  // Bank payments: one row per payment date (orders paid that day, ads cut
  // that day). Received when Meesho has sent its orders' money (a Paid file
  // with Transaction IDs), or, for a day with ads only, when they were cut.
  // A day whose date has come but whose money isn't sent yet is processing.
  const days = new Map();
  const day = (d) => {
    if (!days.has(d)) days.set(d, { date: d, paid: false, orders: 0, order_money: 0, ads: 0, ads_cut: false });
    return days.get(d);
  };
  for (const p of payments) {
    if (!p.payment_date || p.settlement === 0) continue;
    const d = day(p.payment_date);
    d.orders += 1;
    d.order_money += p.settlement;
    if (p.is_paid) d.paid = true;
  }
  for (const a of ads) {
    const d = day(a.deduction_date);
    d.ads += a.total_cost;
    if (a.is_deducted) d.ads_cut = true;
  }
  const bank = [...days.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => {
      const received = d.paid || (d.orders === 0 && d.ads_cut);
      return {
        ...d,
        received,
        status: received ? 'received' : d.date <= today ? 'processing' : 'upcoming',
        you_get: d.order_money - d.ads,
      };
    });
  const received = sum(bank.filter((d) => d.received), (d) => d.you_get);
  const coming = sum(bank.filter((d) => !d.received), (d) => d.you_get);

  const packs = delivered + shipped;
  const leftPerPack = packs ? (orderMoney - adsTotal) / packs : null;
  const adsShare = orderMoney > 0 ? adsTotal / orderMoney : null;

  // RTO: ad money spent on orders that came back, estimated from the
  // average ad cost per ad order.
  const rto = rows.filter((r) => r.status === 'RTO');
  const adOrders = rows.filter((r) => r.is_ad);
  const rtoAdOrders = rto.filter((r) => r.is_ad).length;
  const adWaste = adOrders.length ? (adsTotal / adOrders.length) * rtoAdOrders : 0;

  const byDate = new Map();
  for (const r of rows) {
    if (!r.date) continue;
    if (!byDate.has(r.date)) byDate.set(r.date, { date: r.date, Delivered: 0, Shipped: 0, Cancelled: 0, RTO: 0, Returned: 0, 'Needs check': 0 });
    byDate.get(r.date)[r.status] += 1;
  }

  const typeRow = (type, list) => ({
    type,
    orders: list.length,
    delivered: list.filter((r) => r.status === 'Delivered').length,
    meesho_pays: rs(sum(list.filter((r) => MONEY_PAYMENTS.has(r.payment)), (r) => r.meesho_pays ?? 0)),
  });

  const statusCounts = { Delivered: delivered, Shipped: shipped, Cancelled: count('Cancelled'), RTO: rto.length };
  if (count('Returned')) statusCounts.Returned = count('Returned');
  if (count('Needs check')) statusCounts['Needs check'] = count('Needs check');

  return {
    empty: rows.length === 0 && ads.length === 0 && gst.length === 0,
    summary: {
      ads_share: adsShare === null ? null : Math.round(adsShare * 100),
      left_per_pack: leftPerPack === null ? null : rs(leftPerPack),
    },
    kpis: {
      received: rs(received),
      coming_soon: rs(coming),
      after_delivery: rs(afterDelivery),
      ads_cut: rs(adsTotal),
      orders: rows.length,
      delivered,
      order_money: rs(orderMoney),
      left_per_pack: leftPerPack === null ? null : rs(leftPerPack),
    },
    bank_payments: bank.map((d) => ({
      date: d.date,
      status: d.status,
      orders: d.orders,
      order_money: rs(d.order_money),
      ads_cut: rs(d.ads),
      you_get: rs(d.you_get),
    })),
    status_counts: statusCounts,
    orders_by_date: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    rto: {
      orders: rto.length,
      sales_lost: rs(sum(rto, (r) => r.rto_lost_sale)),
      meesho_charge: rs(sum(rto, (r) => r.rto_charge)),
      ad_waste_estimate: rs(adWaste),
      list: rto.map((r) => ({ sub_order_no: r.sub_order_no, date: r.date, product: r.product, size: r.size, sale_price: rs(r.sale_price), is_ad: r.is_ad, state: r.state })),
    },
    ad_vs_normal: [typeRow('Ad orders', adOrders), typeRow('Normal orders', rows.filter((r) => !r.is_ad))],
    products: byProduct(rows),
    // { sizes: [{ size, orders, delivered, rto, returned, cancelled,
    // sale_value }], missing }: which sizes sell most.
    by_size: bySize(rows),
    gst: gstSummary(gst),
    // Every order, for app versions before the paged order list
    // (GET /:channel/orders). Newer apps don't read it.
    orders: rows.map(orderOut),
  };
}

// One order as the API sends it (rupees, not paise).
function orderOut(r) {
  return {
    sub_order_no: r.sub_order_no,
    date: r.date,
    product: r.product,
    sku: r.sku,
    size: r.size,
    state: r.state,
    is_ad: r.is_ad,
    status: r.status,
    payment: r.payment,
    payment_date: r.payment_date,
    sale_price: rs(r.sale_price),
    meesho_pays: r.meesho_pays === null ? null : rs(r.meesho_pays),
    in_orders_file: r.in_orders_file,
  };
}

const STATUS_ORDER = ['Delivered', 'Shipped', 'Cancelled', 'RTO', 'Returned', 'Needs check'];

// The key an order's product is grouped by: its SKU, else its name.
const productKey = (r) => r.sku || r.product || 'Unknown';

// The name to show for a product: Meesho's files spell one SKU's name a
// few ways (a .csv can turn "–" into "?"); the most used clean one wins.
function productName(list) {
  const n = new Map();
  for (const r of list) if (r.product) n.set(r.product, (n.get(r.product) ?? 0) + 1);
  const names = [...n.entries()].sort(
    (a, b) => Number(a[0].includes('?')) - Number(b[0].includes('?')) || b[1] - a[1] || a[0].localeCompare(b[0])
  );
  // No clean spelling at all: " ? " between words was a dash.
  return names[0]?.[0]?.replace(/ \? /g, ' – ') ?? null;
}

// One row per product (SKU): orders by status, sale value of the orders that
// went out, and what Meesho pays for them; most orders first.
function byProduct(rows) {
  const groups = new Map();
  for (const r of rows) {
    const k = productKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.entries()]
    .map(([key, list]) => {
      const c = (s) => list.filter((r) => r.status === s).length;
      return {
        sku: list.find((r) => r.sku)?.sku ?? null,
        key,
        product: productName(list),
        orders: list.length,
        delivered: c('Delivered'),
        shipped: c('Shipped'),
        cancelled: c('Cancelled'),
        rto: c('RTO'),
        returned: c('Returned'),
        ad_orders: list.filter((r) => r.is_ad).length,
        sale_value: rs(sum(list.filter((r) => r.status !== 'Cancelled'), (r) => r.sale_price)),
        meesho_pays: rs(sum(list.filter((r) => MONEY_PAYMENTS.has(r.payment)), (r) => r.meesho_pays ?? 0)),
        // Its sizes, most ordered first (orders without a size left out).
        sizes: bySize(list).sizes.map((s) => ({ size: s.size, orders: s.orders })),
      };
    })
    .sort((a, b) => b.orders - a.orders || (a.product ?? '').localeCompare(b.product ?? ''));
}

// Sizes in Meesho's files vary in spacing and case ("2-3 years", "2-3 Years ").
const sizeLabel = (s) => String(s).trim().replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// Which sizes sell: one row per size (most ordered first) with how the
// orders ended. Size is only in the Orders file: [missing] counts the orders
// without one.
function bySize(rows) {
  const groups = new Map();
  let missing = 0;
  for (const r of rows) {
    if (!r.size || !String(r.size).trim()) {
      missing += 1;
      continue;
    }
    const k = sizeLabel(r.size);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const sizes = [...groups.entries()]
    .map(([size, list]) => {
      const c = (s) => list.filter((r) => r.status === s).length;
      return {
        size,
        orders: list.length,
        delivered: c('Delivered'),
        rto: c('RTO'),
        returned: c('Returned'),
        cancelled: c('Cancelled'),
        sale_value: rs(sum(list.filter((r) => r.status !== 'Cancelled'), (r) => r.sale_price)),
      };
    })
    .sort((a, b) => b.orders - a.orders || b.delivered - a.delivered || a.size.localeCompare(b.size));
  return { sizes, missing };
}
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// YYYY-MM-DD n days before/after ymd.
function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// One page of the order list, newest first (order date, then order no).
// query: offset, limit (1-100, default 10), search (order no / product /
// state), status, payment, type (ad|normal), product (its key: the SKU),
// from/to (YYYY-MM-DD, both
// included) and today (the app's own date, for the Today / Week / Month
// counts; the server's UTC date if missing).
// Returns the page plus: total (matching orders), has_more, counts for the
// date tabs (all, today, week = last 7 days, month = this month) after search
// and filters, and the statuses / payments there are (for the filter sheet).
function listOrders(rows, query = {}) {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 10, 1), 100);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  const q = String(query.search ?? '').trim().toLowerCase();
  const today = YMD.test(query.today ?? '') ? query.today : new Date().toISOString().slice(0, 10);
  const from = YMD.test(query.from ?? '') ? query.from : null;
  const to = YMD.test(query.to ?? '') ? query.to : null;

  const filtered = rows.filter(
    (r) =>
      (!q ||
        r.sub_order_no.toLowerCase().includes(q) ||
        (r.product ?? '').toLowerCase().includes(q) ||
        (r.state ?? '').toLowerCase().includes(q)) &&
      (!query.status || r.status === query.status) &&
      (!query.payment || r.payment === query.payment) &&
      (!query.product || productKey(r) === query.product) &&
      (query.type !== 'ad' || r.is_ad) &&
      (query.type !== 'normal' || !r.is_ad)
  );
  const between = (r, a, b) => r.date !== null && r.date >= a && r.date <= b;
  const inRange = filtered
    .filter((r) => (!from || (r.date !== null && r.date >= from)) && (!to || (r.date !== null && r.date <= to)))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.sub_order_no.localeCompare(a.sub_order_no));
  const page = inRange.slice(offset, offset + limit);
  const statuses = [...new Set(rows.map((r) => r.status))].sort(
    (a, b) => (STATUS_ORDER.indexOf(a) + 1 || 99) - (STATUS_ORDER.indexOf(b) + 1 || 99)
  );

  return {
    empty: rows.length === 0,
    total: inRange.length,
    offset,
    limit,
    has_more: offset + page.length < inRange.length,
    counts: {
      all: filtered.length,
      today: filtered.filter((r) => r.date === today).length,
      week: filtered.filter((r) => between(r, addDays(today, -6), today)).length,
      month: filtered.filter((r) => between(r, `${today.slice(0, 8)}01`, today)).length,
    },
    statuses,
    payments: [...new Set(rows.map((r) => r.payment))].sort(),
    // For the filter sheet: every product, most orders first.
    products: byProduct(rows).map((p) => ({ key: p.key, sku: p.sku, product: p.product, orders: p.orders })),
    orders: page.map(orderOut),
  };
}

module.exports = { buildReport, listOrders, gstSummary, statusOf, paymentOf, joinOrders, byProduct, bySize, productKey, productName };
