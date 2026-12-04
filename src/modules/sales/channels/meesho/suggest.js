// What to upload next: looks at the saved Meesho rows and says which file is
// missing, for which month, and why (pure: rows in, suggestions out). Dates
// are YYYY-MM-DD strings.

const { joinOrders } = require('./report');

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const monthOf = (ymd) => (ymd ? ymd.slice(0, 7) : null);
const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shortDay = (ymd) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1].slice(0, 3)}`;

// Counts [rows] by the month [dateOf] gives (rows without a date skipped).
function byMonth(rows, dateOf) {
  const m = new Map();
  for (const r of rows) {
    const ym = monthOf(dateOf(r));
    if (ym) m.set(ym, [...(m.get(ym) ?? []), r]);
  }
  return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0])); // newest first
}

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// Rules, most important first (they change money in the report):
//  1. paid      payments / ad charges whose date has passed but no Paid file
//               says they were paid -> the Paid file for that month.
//  2. orders    orders only in payment files (no size, no state) -> the
//               Orders file for the month they were ordered.
//  3. payments  orders in an Orders file (not cancelled) in no payment file.
//  4. ads       months with ad orders but no ad charges -> Ads cost file.
//  5. gst       finished months with delivered orders but no GST rows.
//  6. upcoming  the Upcoming file is a week old (or never uploaded).
// Returns { items: [{ kind, month, title, reason, count }], total }; items
// are capped at [limit], total counts all of them.
function suggestUploads({ orders = [], payments = [], ads = [], gst = [], uploads = {}, today, limit = 8 }) {
  const items = [];
  const thisMonth = monthOf(today);
  if (!orders.length && !payments.length && !ads.length && !gst.length) {
    return {
      items: [{
        kind: 'orders',
        month: null,
        title: 'Upload your Orders file',
        reason: 'Nothing is uploaded yet. Start with the Orders file, then the payment files.',
        count: 0,
      }],
      total: 1,
    };
  }

  // 1. Due but not marked paid.
  const duePay = payments.filter((p) => !p.is_paid && p.payment_date && p.payment_date < today);
  const dueAds = ads.filter((a) => !a.is_deducted && a.deduction_date < today);
  const dueMonths = new Map();
  for (const [ym, list] of byMonth(duePay, (p) => p.payment_date)) dueMonths.set(ym, { pay: list, ads: [] });
  for (const [ym, list] of byMonth(dueAds, (a) => a.deduction_date)) {
    dueMonths.set(ym, { pay: dueMonths.get(ym)?.pay ?? [], ads: list });
  }
  for (const [ym, { pay, ads: a }] of [...dueMonths.entries()].sort((x, y) => y[0].localeCompare(x[0]))) {
    const last = [...pay.map((p) => p.payment_date), ...a.map((x) => x.deduction_date)].sort().pop();
    const what = [pay.length && plural(pay.length, 'payment'), a.length && plural(a.length, 'ad charge')]
      .filter(Boolean)
      .join(' and ');
    items.push({
      kind: 'paid',
      month: ym,
      title: `Upload the Paid payments file for ${monthName(ym)}`,
      reason:
        `${what} due by ${shortDay(last)} ${pay.length + a.length === 1 ? "isn't" : "aren't"} marked as sent to your bank yet. ` +
        "Once Meesho's Paid file shows a Transaction ID for them, upload it again.",
      count: pay.length + a.length,
    });
  }

  // 2. Orders only in payment files.
  const inOrders = new Set(orders.map((o) => o.sub_order_no));
  const onlyPaid = payments.filter((p) => !inOrders.has(p.sub_order_no));
  for (const [ym, list] of byMonth(onlyPaid, (p) => p.order_date)) {
    items.push({
      kind: 'orders',
      month: ym,
      title: `Upload the Orders file for ${monthName(ym)}`,
      reason: `${plural(list.length, 'order')} from this month ${list.length === 1 ? 'is' : 'are'} only in payment files, so size and customer state are missing.`,
      count: list.length,
    });
  }

  // 3. Orders with no payment row.
  const inPay = new Set(payments.map((p) => p.sub_order_no));
  const noPay = orders.filter(
    (o) => !inPay.has(o.sub_order_no) && !/CANCEL/i.test(o.status_raw ?? '') && o.order_date
  );
  // The last 30 days: one item, the Upcoming file has them.
  const isRecent = (o) => daysBetween(o.order_date, today) <= 30;
  const recent = noPay.filter(isRecent);
  if (recent.length) {
    items.push({
      kind: 'upcoming',
      month: null,
      title: 'Upload the latest Upcoming payments file',
      reason: `${plural(recent.length, 'recent order')} ${recent.length === 1 ? "isn't" : "aren't"} in any payment file yet, so ${recent.length === 1 ? 'its' : 'their'} money isn't counted.`,
      count: recent.length,
    });
  }
  for (const [ym, list] of byMonth(noPay.filter((o) => !isRecent(o)), (o) => o.order_date)) {
    items.push({
      kind: 'paid',
      month: ym,
      title: `Upload the payment files covering ${monthName(ym)} orders`,
      reason: `${plural(list.length, 'order')} from ${monthName(ym)} ${list.length === 1 ? "isn't" : "aren't"} in any payment file yet, so their money isn't counted.`,
      count: list.length,
    });
  }

  // 4. Ad orders but no ad charges that month.
  const adMonths = new Set(ads.map((a) => monthOf(a.ad_date)));
  const rows = joinOrders(orders, payments);
  const adOrders = rows.filter((r) => r.is_ad && r.date && monthOf(r.date) !== thisMonth);
  for (const [ym, list] of byMonth(adOrders, (r) => r.date)) {
    if (adMonths.has(ym)) continue;
    items.push({
      kind: 'ads',
      month: ym,
      title: `Upload the Ads cost file for ${monthName(ym)}`,
      reason: `${plural(list.length, 'ad order')} this month but no ad charges saved, so your ad spend looks lower than it is.`,
      count: list.length,
    });
  }

  // 5. Finished months with delivered orders but no GST rows.
  const gstMonths = new Set(gst.filter((g) => g.gst_kind !== 'return').map((g) => monthOf(g.order_date)));
  const delivered = rows.filter((r) => r.status === 'Delivered' && r.date && monthOf(r.date) < thisMonth);
  for (const [ym, list] of byMonth(delivered, (r) => r.date)) {
    if (gstMonths.has(ym)) continue;
    items.push({
      kind: 'gst',
      month: ym,
      title: `Upload the GST report for ${monthName(ym)}`,
      reason: `${plural(list.length, 'delivered order')} this month, but no GST rows saved.`,
      count: list.length,
    });
  }

  // 6. The Upcoming file changes every few days.
  const lastUp = uploads.upcoming?.uploaded_at;
  const upDay = lastUp ? new Date(lastUp).toISOString().slice(0, 10) : null;
  const age = upDay ? daysBetween(upDay, today) : null;
  if (!items.some((i) => i.kind === 'upcoming') && (age === null || age >= 7)) {
    items.push({
      kind: 'upcoming',
      month: null,
      title: 'Upload the latest Upcoming payments file',
      reason:
        age === null
          ? "It isn't uploaded yet: it shows the money Meesho will pay you next."
          : `The last one is from ${shortDay(upDay)} (${age} days ago). Meesho updates it every few days.`,
      count: 0,
    });
  }

  return { items: items.slice(0, limit), total: items.length };
}

module.exports = { suggestUploads, monthName };
