// A sales channel's expenses, worked out per order (pure: rows in, result
// out). Money is in paise inside and rupees (2 decimals) in the result; dates
// are YYYY-MM-DD strings.
//
// Per order:
//  - your product costs, entered once per product (e.g. T-shirt 100, packing
//    5, labour 5), times the pieces in the order:
//      Delivered / Shipped    every cost;
//      RTO / Returned         only the costs marked "lost on return" (packing,
//                             labour): the piece itself comes back;
//      Cancelled              nothing (cancelled orders aren't listed).
//  - the channel's charges: what the customer paid minus what the channel
//    pays you (shipping, fees, TCS/TDS); on an RTO or return, the return
//    charge. Unknown (null) until the order is in a payment file.
// Ads are charged per day, not per order: they are added by month.

const { productKey, productName } = require('../../sales/channels/meesho/report');

const rs = (p) => Math.round(p) / 100;
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const monthOf = (ymd) => (ymd ? ymd.slice(0, 7) : null);

const RETURNED = new Set(['RTO', 'Returned']);
const MAX_ITEMS = 12;

class CostError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// The saved items, checked: [{ name, amount (rupees), on_return }] -> the
// same with amount in paise. Throws CostError with a plain message.
function cleanItems(items) {
  if (!Array.isArray(items)) throw new CostError('items must be a list');
  if (items.length > MAX_ITEMS) throw new CostError(`At most ${MAX_ITEMS} costs per product`);
  const seen = new Set();
  return items.map((it, i) => {
    const name = String(it?.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name) throw new CostError(`Cost ${i + 1} needs a name`);
    if (name.length > 40) throw new CostError(`"${name.slice(0, 20)}…" is too long (40 letters at most)`);
    if (seen.has(name.toLowerCase())) throw new CostError(`"${name}" is listed twice`);
    seen.add(name.toLowerCase());
    const amount = Number(it?.amount);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) {
      throw new CostError(`Enter an amount from 0 to 10,00,000 for "${name}"`);
    }
    return { name, amount: Math.round(amount * 100), on_return: Boolean(it?.on_return) };
  });
}

// The items as the API sends them (rupees).
const itemsOut = (items) => items.map((i) => ({ name: i.name, amount: rs(i.amount), on_return: i.on_return }));

// One order's product cost: { lines: [{ name, amount }], total } in paise.
function productCost(status, quantity, items) {
  if (!items || status === 'Cancelled') return { lines: [], total: 0 };
  const q = quantity > 0 ? quantity : 1;
  const lines = items
    .filter((i) => !RETURNED.has(status) || i.on_return)
    .map((i) => ({ name: i.name, amount: i.amount * q }));
  return { lines, total: sum(lines, (l) => l.amount) };
}

// What the channel kept from the order (paise), or null when it isn't in a
// payment file yet.
function channelCharge(r) {
  if (r.status === 'Cancelled') return 0;
  if (r.meesho_pays === null || r.meesho_pays === undefined) return null;
  const got = RETURNED.has(r.status) ? 0 : r.sale_price ?? 0;
  return Math.max(0, got - r.meesho_pays);
}

// The products to set costs for: the channel's products from its orders
// (most orders first), then saved ones with no orders (added by hand).
// [saved]: [{ product_key, product_name, items (paise) }].
function productList(rows, saved) {
  const costs = new Map(saved.map((c) => [c.product_key, c]));
  const groups = new Map();
  for (const r of rows) {
    if (r.status === 'Cancelled') continue;
    const k = productKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = (key, name, sku, orders, c) => ({
    key,
    name,
    sku,
    orders,
    items: itemsOut(c?.items ?? []),
    // One delivered piece, and one RTO / returned piece.
    per_piece: rs(sum(c?.items ?? [], (i) => i.amount)),
    per_return: rs(sum((c?.items ?? []).filter((i) => i.on_return), (i) => i.amount)),
    has_cost: Boolean(c?.items?.length),
  });
  const list = [...groups.entries()]
    .map(([k, l]) => out(k, productName(l) ?? k, l.find((r) => r.sku)?.sku ?? null, l.length, costs.get(k)))
    .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
  for (const c of saved) {
    if (!groups.has(c.product_key)) list.push(out(c.product_key, c.product_name ?? c.product_key, null, 0, c));
  }
  return list;
}

// Sales and profit: an order's sale is what the customer paid when it went
// out (0 on an RTO or return); profit = sales - expenses (product costs,
// the channel's charges, ads), i.e. what the channel paid you minus your
// costs and ads.
//
// The Expenses / Profit report for a channel.
// rows: joined orders (see joinOrders: status, quantity, sale_price,
//   meesho_pays...); ads: [{ ad_date, total_cost }]; saved: product costs.
// query: from, to (order / ad day), product (key), search (order no.),
//   offset, limit (20 by default, at most 100; 0 = no order list).
function buildExpenses({ rows = [], ads = [], saved = [], query = {} }) {
  const costs = new Map(saved.map((c) => [c.product_key, c.items]));
  const ymd = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? '') ? v : null);
  const from = ymd(query.from);
  const to = ymd(query.to);
  const inRange = (d) => (!from || (d && d >= from)) && (!to || (d && d <= to));
  const product = query.product ? String(query.product) : null;
  const search = String(query.search ?? '').trim().toLowerCase();

  const live = rows.filter((r) => r.status !== 'Cancelled' && inRange(r.date));
  const all = live.map((r) => {
    const key = productKey(r);
    const items = costs.get(key);
    const pc = productCost(r.status, r.quantity, items);
    const charge = channelCharge(r);
    return {
      sub_order_no: r.sub_order_no,
      date: r.date,
      key,
      product: r.product,
      size: r.size ?? null,
      status: r.status,
      quantity: r.quantity || 1,
      sale: RETURNED.has(r.status) ? 0 : r.sale_price ?? 0,
      // What an RTO / return would have sold for.
      lost_sale: RETURNED.has(r.status) ? r.sale_price ?? 0 : 0,
      lines: pc.lines,
      product_cost: pc.total,
      has_cost: Boolean(items?.length),
      charges: charge,
      total: pc.total + (charge ?? 0),
    };
  });
  const adRows = product ? [] : ads.filter((a) => inRange(a.ad_date));
  const picked = all.filter(
    (o) => (!product || o.key === product) && (!search || o.sub_order_no.toLowerCase().includes(search))
  );

  // Where the money goes: each cost name, then the channel's charges and ads.
  // Per cost name, the products it came from: pieces sold and returned
  // (when the cost is lost on a return), the cost of one piece, the total.
  const byName = new Map();
  const byNameProduct = new Map();
  for (const o of picked) {
    for (const l of o.lines) {
      byName.set(l.name, (byName.get(l.name) ?? 0) + l.amount);
      if (!byNameProduct.has(l.name)) byNameProduct.set(l.name, new Map());
      const g = byNameProduct.get(l.name);
      if (!g.has(o.key)) g.set(o.key, { key: o.key, orders: [], sold: 0, returned: 0, amount: 0, each: 0 });
      const p = g.get(o.key);
      p.orders.push(o);
      if (RETURNED.has(o.status)) p.returned += o.quantity;
      else p.sold += o.quantity;
      p.amount += l.amount;
      p.each = l.amount / o.quantity;
    }
  }
  const itemProducts = (name) =>
    [...(byNameProduct.get(name)?.values() ?? [])]
      .map((p) => ({
        key: p.key,
        product: productName(p.orders) ?? p.key,
        each: rs(p.each),
        sold_pieces: p.sold,
        returned_pieces: p.returned,
        amount: rs(p.amount),
      }))
      .sort((a, b) => b.amount - a.amount || a.product.localeCompare(b.product));
  const productTotal = sum(picked, (o) => o.product_cost);
  const chargeTotal = sum(picked, (o) => o.charges ?? 0);
  const adTotal = sum(adRows, (a) => a.total_cost ?? 0);
  const salesTotal = sum(picked, (o) => o.sale);
  const expenseTotal = productTotal + chargeTotal + adTotal;

  const months = new Map();
  const month = (ym) => {
    if (!months.has(ym)) months.set(ym, { month: ym, orders: 0, sales: 0, product_cost: 0, charges: 0, ads: 0 });
    return months.get(ym);
  };
  for (const o of picked) {
    if (!o.date) continue;
    const m = month(monthOf(o.date));
    m.orders += 1;
    m.sales += o.sale;
    m.product_cost += o.product_cost;
    m.charges += o.charges ?? 0;
  }
  for (const a of adRows) month(monthOf(a.ad_date)).ads += a.total_cost ?? 0;

  const uncosted = new Map();
  for (const o of picked) if (!o.has_cost) uncosted.set(o.key, (uncosted.get(o.key) ?? 0) + 1);

  const sorted = [...picked].sort(
    (a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.sub_order_no.localeCompare(a.sub_order_no)
  );
  const offset = Math.max(0, Number.parseInt(query.offset, 10) || 0);
  const asked = Number.parseInt(query.limit, 10);
  const limit = asked === 0 ? 0 : Math.min(100, Math.max(1, asked || 20));

  // Products for the filter: name and order count in this range.
  const prodGroups = new Map();
  for (const o of all) {
    if (!prodGroups.has(o.key)) prodGroups.set(o.key, []);
    prodGroups.get(o.key).push(o);
  }

  return {
    summary: {
      orders: picked.length,
      product_cost: rs(productTotal),
      charges: rs(chargeTotal),
      ads: rs(adTotal),
      total: rs(expenseTotal),
      sales: rs(salesTotal),
      // What the channel pays you for these orders (sales - its charges).
      payout: rs(salesTotal - chargeTotal),
      profit: rs(salesTotal - expenseTotal),
      // Orders not in a payment file yet: their charges aren't known.
      charges_waiting: picked.filter((o) => o.charges === null).length,
      // Orders whose product has no costs saved (counted as 0).
      uncosted_products: uncosted.size,
      uncosted_orders: sum([...uncosted.values()], (n) => n),
      returned_orders: picked.filter((o) => RETURNED.has(o.status)).length,
      // Orders that stayed sold (delivered / shipped), and the sale value
      // the RTOs and returns would have brought.
      sold_orders: picked.filter((o) => !RETURNED.has(o.status)).length,
      delivered_orders: picked.filter((o) => o.status === 'Delivered').length,
      shipped_orders: picked.filter((o) => o.status === 'Shipped').length,
      rto_orders: picked.filter((o) => o.status === 'RTO').length,
      // Cancelled orders in the range: no sale, no costs.
      cancelled_orders: product || search ? 0 : rows.filter((r) => r.status === 'Cancelled' && inRange(r.date)).length,
      // Sales of the orders whose payment is in (their charges are known).
      sales_paid: rs(sum(picked.filter((o) => o.charges !== null), (o) => o.sale)),
      returned_value: rs(sum(picked, (o) => o.lost_sale)),
    },
    breakdown: [
      ...[...byName.entries()].sort((a, b) => b[1] - a[1]).map(([name, p]) => ({ name, kind: 'product', amount: rs(p), products: itemProducts(name) })),
      { name: 'Channel charges', kind: 'charges', amount: rs(chargeTotal) },
      ...(product ? [] : [{ name: 'Ads', kind: 'ads', amount: rs(adTotal) }]),
    ].filter((b) => b.amount > 0),
    by_month: [...months.values()]
      .sort((a, b) => b.month.localeCompare(a.month))
      .map((m) => ({
        month: m.month,
        orders: m.orders,
        product_cost: rs(m.product_cost),
        charges: rs(m.charges),
        ads: rs(m.ads),
        total: rs(m.product_cost + m.charges + m.ads),
        sales: rs(m.sales),
        profit: rs(m.sales - m.product_cost - m.charges - m.ads),
      })),
    // Profit per product, before ads (ads aren't per product); most sales first.
    by_product: [...prodGroups.entries()]
      .map(([key, l]) => {
        const list = l.filter((o) => picked.includes(o));
        const sales = sum(list, (o) => o.sale);
        const pc = sum(list, (o) => o.product_cost);
        const ch = sum(list, (o) => o.charges ?? 0);
        return {
          key,
          product: productName(list) ?? key,
          orders: list.length,
          returned: list.filter((o) => RETURNED.has(o.status)).length,
          has_cost: list.every((o) => o.has_cost),
          sales: rs(sales),
          product_cost: rs(pc),
          charges: rs(ch),
          profit: rs(sales - pc - ch),
        };
      })
      .filter((p) => p.orders > 0)
      .sort((a, b) => b.sales - a.sales || a.product.localeCompare(b.product)),
    products: [...prodGroups.entries()]
      .map(([key, l]) => ({ key, product: productName(l) ?? key, orders: l.length }))
      .sort((a, b) => b.orders - a.orders || a.product.localeCompare(b.product)),
    total: sorted.length,
    offset,
    limit,
    items: sorted.slice(offset, offset + limit).map((o) => ({
      sub_order_no: o.sub_order_no,
      date: o.date,
      product: o.product,
      size: o.size,
      status: o.status,
      quantity: o.quantity,
      lines: o.lines.map((l) => ({ name: l.name, amount: rs(l.amount) })),
      product_cost: rs(o.product_cost),
      has_cost: o.has_cost,
      charges: o.charges === null ? null : rs(o.charges),
      total: rs(o.total),
    })),
  };
}

module.exports = { cleanItems, itemsOut, productCost, channelCharge, productList, buildExpenses, CostError };
