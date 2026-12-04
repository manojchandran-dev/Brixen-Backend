// How an upload combines with what's saved (pure: rows in, rows out). Rows
// are keyed; an upload writes one row per key in the file, so uploading the
// same file again updates instead of duplicating.

const orderKey = (r) => r.sub_order_no;
const adKey = (r) => `${r.ad_date}|${r.campaign_id}|${r.deduction_date}`;

// Orders file rows replace the saved ones.
function mergeOrders(_existing, incoming) {
  return incoming.map((r) => ({ ...r }));
}

// A payment file's order rows. The Paid file marks them paid. The Upcoming
// file marks them unpaid -- except one already paid, which keeps its paid
// money and only takes the fresher live status.
function mergePayments(existing, incoming, kind) {
  return incoming.map(({ transferred, ...r }) => {
    const prev = existing.get(orderKey(r));
    if (kind === 'upcoming' && prev?.is_paid) {
      return { ...prev, live_status: r.live_status ?? prev.live_status };
    }
    // A Paid file's row is paid once Meesho has sent the money: it has a
    // Transaction ID. Without one (payment date set, transfer not done yet)
    // it stays unpaid, as in Meesho's Completed payments. A file with no
    // Transaction ID column (older format): paid.
    return { ...r, is_paid: kind === 'paid' && transferred !== false };
  });
}

// Ad charges: deducted from the Paid file; an Upcoming file never undoes that.
// The Ads cost file (kind 'ads') takes the amounts; a charge counts as
// deducted once its deduction date has come ([today], YYYY-MM-DD) or a Paid
// file said so.
function mergeAds(existing, incoming, kind, today = new Date().toISOString().slice(0, 10)) {
  return incoming.map((r) => {
    const prev = existing.get(adKey(r));
    if (kind === 'upcoming' && prev?.is_deducted) return { ...prev };
    if (kind === 'ads') return { ...r, is_deducted: Boolean(prev?.is_deducted) || r.deduction_date <= today };
    return { ...r, is_deducted: kind === 'paid' };
  });
}

// Applies rows to an in-memory store (Map by key), as saving does.
function applyRows(store, rows, key) {
  for (const r of rows) store.set(key(r), r);
}

module.exports = { orderKey, adKey, mergeOrders, mergePayments, mergeAds, applyRows };
