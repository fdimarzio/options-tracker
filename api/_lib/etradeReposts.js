// api/_lib/etradeReposts.js
// ETrade delivers a fill when it happens (postDate 0) and again once it has
// posted (postDate set), under a different transaction id. A posted record is a
// re-send while the contracts already booked for that trade date account for it.
//
// Quantities are summed over every contract row, so it does not matter that a
// partial close split an opening row, or that several fills share a closing row.

const FILL_TYPES = ["STO", "BTO", "STC", "BTC"];
const TOLERANCE_CENTS = 10; // same allowance the importer's ETrade duplicate check uses

const keyOf = r => [
  String(r.stock || "").toUpperCase(), r.opt_type, r.type, parseFloat(r.strike),
  String(r.expires).slice(0, 10), String(r.account || "").toLowerCase(), r.date_exec,
].join("|");
const cents = r => Math.round(Math.abs(+r.premium || 0) * 100);

export const isPostedEtradeFill = t =>
  String(t.schwab_transaction_id).startsWith("etrade_") && +t.raw?.postDate > 0 && FILL_TYPES.includes(t.opt_type);

/**
 * @param fetched  parsed option records from this fetch (with .raw)
 * @param booked   contract rows covering the fetched trade dates
 * @param knownIds ids already recorded as applied
 * @returns the Set of fetched records that are re-sends of booked fills
 */
export function selectRepostedFills(fetched, booked, knownIds) {
  const left = new Map();
  for (const r of booked) {
    const v = left.get(keyOf(r)) || { qty: 0, cents: 0 };
    v.qty += +r.qty || 0;
    v.cents += cents(r);
    left.set(keyOf(r), v);
  }
  const consume = (v, t) => { v.qty -= +t.qty; v.cents -= cents(t); };

  const posted = fetched.filter(isPostedEtradeFill);
  // A record booked under this very id accounts for its own contracts
  for (const t of posted) {
    const v = left.get(keyOf(t));
    if (v && knownIds.has(String(t.schwab_transaction_id))) consume(v, t);
  }

  const resent = new Set();
  for (const t of posted) {
    if (knownIds.has(String(t.schwab_transaction_id))) continue;
    const v = left.get(keyOf(t));
    if (v && v.qty >= +t.qty && v.cents >= cents(t) - TOLERANCE_CENTS) {
      consume(v, t);
      resent.add(t);
    }
  }
  return resent;
}
