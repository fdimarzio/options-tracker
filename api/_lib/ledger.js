// api/_lib/ledger.js
// Picks which broker records still need a stock_transactions row.
//
// The ledger is re-read over a fixed number of days on every run, independent of
// option activity, so this has to be safe to apply to the same records again and
// again.

// How far back each broker's ledger is re-read. Schwab ids are stable, so 30 days
// is cheap insurance against an outage. ETrade reissues ids and returns 50 rows
// per page, so it stays at the 10 days the importer already reached back.
export const LEDGER_LOOKBACK_DAYS = { schwab: 30, etrade: 10 };

// Buys and sells can be option assignments, which have to be matched to their
// contract before they are saved. Everything else can be saved straight away.
export const isTradeRow = r => r.transaction_type === "BUY" || r.transaction_type === "SELL";

// symbol|type|YYYY-MM-DD (New York)|amount in cents|account
export function ledgerFingerprint(r) {
  const date = r.trade_date
    ? new Date(r.trade_date).toLocaleString("en-CA", { timeZone: "America/New_York" }).slice(0, 10)
    : "";
  return `${r.symbol || ""}|${r.transaction_type}|${date}|${Math.round(Math.abs(+(r.net_amount || 0)) * 100)}|${r.account}`;
}

/**
 * A fetched record is already recorded when its id is, or when a recorded row
 * with the same fingerprint is left over to account for it (ETrade reissues ids,
 * and hand-entered or inferred rows have none).
 *
 * Each recorded row accounts for one record only, so two identical withdrawals
 * on the same day are both kept.
 */
export function selectUnrecordedLedgerRows(fetched, recorded) {
  const idOf = r => (r.schwab_transaction_id ? String(r.schwab_transaction_id) : null);
  const recordedIds = new Set(recorded.map(idOf).filter(Boolean));
  const fetchedIds = new Set(fetched.map(idOf).filter(Boolean));

  const spare = new Map();
  for (const r of recorded) {
    if (fetchedIds.has(idOf(r))) continue; // already matched by id
    const key = ledgerFingerprint(r);
    spare.set(key, (spare.get(key) || 0) + 1);
  }

  const seen = new Set();
  return fetched.filter(row => {
    const id = idOf(row);
    if (recordedIds.has(id) || seen.has(id)) return false;
    seen.add(id);
    const key = ledgerFingerprint(row);
    if (spare.get(key) > 0) {
      spare.set(key, spare.get(key) - 1);
      return false;
    }
    return true;
  });
}
