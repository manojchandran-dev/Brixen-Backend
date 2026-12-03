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
};

// A raw Meesho status -> Delivered / Shipped / Cancelled / RTO, or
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
// be missing -- a new order can show in a payment file first).
function joinOrders(orders, payments) {
  const byNo = new Map();
  for (const o of orders) byNo.set(o.sub_order_no, { o });
  for (const p of payments) byNo.set(p.sub_order_no, { ...byNo.get(p.sub_order_no), p });
  return [...byNo.entries()].map(([sub_order_no, { o, p }]) => {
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
      state: o?.customer_state ?? null,
      is_ad: Boolean(o?.is_ad || p?.is_ad),
      sale_price: sale,
      status,
      payment,
      payment_date: p?.payment_date ?? null,
      meesho_pays: p ? p.settlement : null,
      rto_lost_sale: status === 'RTO' ? sale : 0,
      rto_charge: status === 'RTO' && p ? p.return_shipping_charge : 0,
    };
  });
}

function buildReport({ orders = [], payments = [], ads = [] }) {
  const rows = joinOrders(orders, payments).sort(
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
  // that day). Received when the Paid file covers it.
  const days = new Map();
  const day = (d) => {
    if (!days.has(d)) days.set(d, { date: d, received: false, orders: 0, order_money: 0, ads: 0 });
    return days.get(d);
  };
  for (const p of payments) {
    if (!p.payment_date || p.settlement === 0) continue;
    const d = day(p.payment_date);
    d.orders += 1;
    d.order_money += p.settlement;
    if (p.is_paid) d.received = true;
  }
  for (const a of ads) {
    const d = day(a.deduction_date);
    d.ads += a.total_cost;
    if (a.is_deducted) d.received = true;
  }
  const bank = [...days.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({ ...d, you_get: d.order_money - d.ads }));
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
    if (!byDate.has(r.date)) byDate.set(r.date, { date: r.date, Delivered: 0, Shipped: 0, Cancelled: 0, RTO: 0, 'Needs check': 0 });
    byDate.get(r.date)[r.status] += 1;
  }

  const typeRow = (type, list) => ({
    type,
    orders: list.length,
    delivered: list.filter((r) => r.status === 'Delivered').length,
    meesho_pays: rs(sum(list.filter((r) => MONEY_PAYMENTS.has(r.payment)), (r) => r.meesho_pays ?? 0)),
  });

  const statusCounts = { Delivered: delivered, Shipped: shipped, Cancelled: count('Cancelled'), RTO: rto.length };
  if (count('Needs check')) statusCounts['Needs check'] = count('Needs check');

  return {
    empty: rows.length === 0 && ads.length === 0,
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
      status: d.received ? 'received' : 'upcoming',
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
    orders: rows.map((r) => ({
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
    })),
  };
}

module.exports = { buildReport, statusOf, paymentOf, joinOrders };
