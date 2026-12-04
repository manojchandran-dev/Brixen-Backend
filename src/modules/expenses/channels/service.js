const prisma = require('../../../prisma/client');
const meesho = require('../../sales/channels/meesho/service');
const { cleanItems, productList, buildExpenses, CostError } = require('./costs');

// Expenses per sales channel: product costs you enter once per product, and
// each order's costs worked out from them (see costs.js). Meesho's orders
// come from its uploads; Flipkart and Amazon have no orders yet, so only
// their product costs can be set (they apply once orders can be uploaded).

const CHANNELS = { meesho: 'Meesho', flipkart: 'Flipkart', amazon: 'Amazon' };
const WITH_ORDERS = { meesho };

function channelName(channel) {
  const c = String(channel ?? '').toLowerCase();
  if (!CHANNELS[c]) {
    const e = new CostError(`Unknown sales channel: ${channel}`);
    e.status = 404;
    throw e;
  }
  return c;
}

async function savedCosts(company_id, channel) {
  const rows = await prisma.channel_product_costs.findMany({ where: { company_id, channel } });
  // Saved in rupees; paise in the code.
  return rows.map((r) => ({
    product_key: r.product_key,
    product_name: r.product_name,
    items: (Array.isArray(r.items) ? r.items : []).map((i) => ({
      name: String(i.name),
      amount: Math.round(Number(i.amount) * 100),
      on_return: Boolean(i.on_return),
    })),
  }));
}

const rowsOf = (company_id, channel) => WITH_ORDERS[channel]?.joinedRows(company_id) ?? Promise.resolve([]);
const adsOf = (company_id, channel) => WITH_ORDERS[channel]?.adCosts(company_id) ?? Promise.resolve([]);

// The products to set costs for, with their saved costs.
async function products(company_id, channel) {
  const c = channelName(channel);
  const [rows, saved] = await Promise.all([rowsOf(company_id, c), savedCosts(company_id, c)]);
  return { channel: c, has_orders: Boolean(WITH_ORDERS[c]), products: productList(rows, saved) };
}

// Saves one product's costs (an empty list removes them).
async function saveProduct(company_id, channel, key, body) {
  const c = channelName(channel);
  const product_key = String(key ?? '').trim();
  if (!product_key || product_key.length > 120) throw new CostError('A product key (SKU or name, up to 120 letters) is needed');
  const items = cleanItems(body?.items);
  const where = { company_id_channel_product_key: { company_id, channel: c, product_key } };
  if (!items.length) {
    await prisma.channel_product_costs.deleteMany({ where: { company_id, channel: c, product_key } });
    return { key: product_key, items: [] };
  }
  const product_name = String(body?.name ?? '').trim().slice(0, 200) || null;
  // Rupees in the database.
  const json = items.map((i) => ({ name: i.name, amount: i.amount / 100, on_return: i.on_return }));
  await prisma.channel_product_costs.upsert({
    where,
    create: { company_id, channel: c, product_key, product_name, items: json },
    update: { product_name, items: json, updated_at: new Date() },
  });
  return { key: product_key, name: product_name, items: json };
}

async function removeProduct(company_id, channel, key) {
  const c = channelName(channel);
  await prisma.channel_product_costs.deleteMany({ where: { company_id, channel: c, product_key: String(key ?? '') } });
  return { key };
}

// The expenses page (see buildExpenses for the query).
async function expenses(company_id, channel, query) {
  const c = channelName(channel);
  const [rows, ads, saved] = await Promise.all([rowsOf(company_id, c), adsOf(company_id, c), savedCosts(company_id, c)]);
  return { channel: c, has_orders: Boolean(WITH_ORDERS[c]), ...buildExpenses({ rows, ads, saved, query }) };
}

module.exports = { products, saveProduct, removeProduct, expenses };
