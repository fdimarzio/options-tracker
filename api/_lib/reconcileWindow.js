// api/_lib/reconcileWindow.js
// Computes the start of the transaction-fetch window for auto-import, so a
// broker settlement transaction that posts while the import job isn't running
// (e.g. over a weekend) still gets picked up on the next run instead of falling
// permanently outside a fixed "today" or "yesterday" window.
//
// Uses the agent's last successful run (ecosystem_heartbeat.last_run_at) as the
// window start, capped by maxLookbackDays so a long-stale heartbeat (outage,
// first-ever run) can't balloon the fetch into re-scanning ancient history.
// Each broker has its own option window, kept as its own ecosystem_heartbeat row,
// so that one broker being down neither skips its records nor makes the other
// broker's records be read again. Until a broker has a row, the shared
// "auto-import" row stands in for it.
export const IMPORT_BROKERS = ["schwab", "etrade"];
export const brokerWindowAgent = broker => `auto-import-${broker}`;

export function brokerLastRunAt(rows, broker) {
  const of = name => (Array.isArray(rows) ? rows : []).find(r => r.agent_name === name)?.last_run_at;
  return of(brokerWindowAgent(broker)) ?? of("auto-import") ?? null;
}

export function computeReconcileWindowStart(lastRunAt, now = new Date(), maxLookbackDays = 10) {
  const floor = new Date(now.getTime() - maxLookbackDays * 86400000);
  if (!lastRunAt) return floor;
  const last = lastRunAt instanceof Date ? lastRunAt : new Date(lastRunAt);
  if (isNaN(last.getTime())) return floor;
  return last.getTime() < floor.getTime() ? floor : last;
}
