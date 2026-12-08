// tests/ledger-import.test.js
// The stock/cash ledger must be saved whether or not any option traded, and
// Schwab's cash records must be classified correctly. Everything here runs the
// real code — the handler tests drive api/auto-import.js with the network faked
// in memory. All data is synthetic.
// Run: npx vitest run tests/ledger-import.test.js

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { classifySchwabCash } from "../api/_lib/schwabCash.js";
import { selectUnrecordedLedgerRows, isTradeRow } from "../api/_lib/ledger.js";

const NOW = "2026-07-15T15:00:00.000Z";
const DB = "http://fake-db.invalid";

// ── In-memory database and brokers ──────────────────────────────────────────
let S;
const reset = () => {
  S = {
    heartbeat: "2026-07-15T14:00:00.000Z",
    schwab: [], etrade: [], ledger: [], contracts: [], writes: [],
    schwabDown: false, ledgerLookupDown: false, etradeIdSuffix: "",
  };
};

const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

async function fakeFetch(url, opts = {}) {
  const u = new URL(url);
  const method = opts.method || "GET";
  const body = typeof opts.body === "string" && opts.body.startsWith("{") ? JSON.parse(opts.body) : null;

  if (u.host === "fake-db.invalid") {
    const table = u.pathname.replace("/rest/v1/", "");
    if (method !== "GET") S.writes.push({ method, table, body, query: u.search });
    if (table === "col_prefs") {
      if (u.search.includes("schwab_tokens")) return reply([{ cols: { accessToken: "t", accessTokenExpiresAt: Date.now() + 1e7 } }]);
      if (u.search.includes("etrade_tokens")) return reply([{ cols: { accessToken: "t", accessTokenSecret: "t" } }]);
      return reply([{ cols: {} }]);
    }
    if (table === "ecosystem_heartbeat") {
      if (method === "POST") { S.heartbeat = body.last_run_at; return reply(null, 201); }
      return reply([{ last_run_at: S.heartbeat }]);
    }
    if (table === "stock_transactions") {
      if (method === "POST") {
        const clash = body.schwab_transaction_id && S.ledger.some(r => r.schwab_transaction_id === body.schwab_transaction_id);
        if (clash) return u.search.includes("on_conflict") ? reply([], 201) : reply({ code: "23505" }, 409);
        S.ledger.push(body);
        return reply([body], 201);
      }
      if (u.search.includes("contract_id=not.is.null")) return reply(S.ledger.filter(r => r.contract_id));
      if (u.search.includes("contract_id=eq.")) return reply([]);
      if (S.ledgerLookupDown) return reply({ message: "unavailable" }, 503);
      return reply(S.ledger);
    }
    if (table === "contracts") {
      if (method === "POST") { const row = { id: S.contracts.length + 1, ...body }; S.contracts.push(row); return reply([row], 201); }
      if (method === "PATCH") {
        const id = +u.searchParams.get("id").replace("eq.", "");
        Object.assign(S.contracts.find(c => c.id === id) || {}, body);
        return reply([{}]);
      }
      if (u.search.includes("opt_type=eq.STO&status=eq.Open")) return reply(S.contracts.filter(c => c.opt_type === "STO" && c.status === "Open"));
      return reply([]);
    }
    return reply([], method === "GET" ? 200 : 201);
  }

  if (u.host === "api.schwabapi.com") {
    if (u.pathname.endsWith("/accountNumbers")) return reply([{ accountNumber: "00000000", hashValue: "H" }]);
    if (u.pathname.endsWith("/transactions")) {
      if (S.schwabDown) return reply({ message: "unauthorized" }, 401);
      const from = Date.parse(u.searchParams.get("startDate"));
      const to = Date.parse(u.searchParams.get("endDate"));
      return reply(S.schwab.filter(x => Date.parse(x.time) >= from && Date.parse(x.time) <= to));
    }
    return reply({});
  }

  if (u.host === "api.etrade.com") {
    if (u.pathname.endsWith("/accounts/list")) return reply({ AccountListResponse: { Accounts: { Account: [{ accountIdKey: "K" }] } } });
    const s = u.searchParams.get("startDate"); // MMDDYYYY
    const from = Date.parse(`${s.slice(4)}-${s.slice(0, 2)}-${s.slice(2, 4)}T00:00:00Z`);
    return reply({ TransactionListResponse: { Transaction: S.etrade
      .filter(x => x.transactionDate >= from)
      .map(x => ({ ...x, transactionId: `${x.transactionId}${S.etradeIdSuffix}` })) } });
  }

  throw new Error(`unexpected request to ${u.host}`);
}

// ── Synthetic records ───────────────────────────────────────────────────────
const cash = (id, type, amount, time, description) => ({
  activityId: id, type, netAmount: amount, time, tradeDate: time, description,
  transferItems: [{ instrument: { assetType: "CURRENCY", symbol: "CURRENCY_USD" }, amount }],
});
const withdrawal = (id, time = "2026-07-15T14:30:00.000Z") => cash(id, "CASH_DISBURSEMENT", -1000, time, "Tfr TEST BANK");
const dividend = id => cash(id, "DIVIDEND_OR_INTEREST", 25, "2026-07-15T14:30:00.000Z", "EXAMPLE CORP");
const interest = id => cash(id, "DIVIDEND_OR_INTEREST", 0.5, "2026-07-15T14:30:00.000Z", "SCHWAB1 INT 05/29-06/28");
const stockTrade = (id, amount, price, time = "2026-07-15T14:30:00.000Z") => ({
  activityId: id, type: "TRADE", netAmount: amount, time, tradeDate: time, description: "",
  transferItems: [{ instrument: { assetType: "EQUITY", symbol: "XYZ" }, amount: Math.abs(amount / price), price }],
});
const optionOpen = id => ({
  activityId: id, type: "TRADE", netAmount: 100, time: "2026-07-15T14:50:00.000Z", tradeDate: "2026-07-15T14:50:00.000Z", description: "",
  transferItems: [{ instrument: { assetType: "OPTION", underlyingSymbol: "QRS", putCall: "CALL", strikePrice: 110, expirationDate: "2026-08-21" }, amount: -1, positionEffect: "OPENING" }],
});
const etradeDividend = id => ({
  transactionId: id, transactionType: "Dividend", transactionDate: Date.parse("2026-07-14T16:00:00Z"),
  amount: 12, accountId: "227156917", brokerage: { product: { securityType: "EQ", symbol: "ABC" } },
});

// ── Driving the handler ─────────────────────────────────────────────────────
let handler;
async function run(query = {}) {
  let out;
  const res = { setHeader() {}, status() { return this; }, json(b) { out = b; return this; }, end() {} };
  await handler({ method: "GET", query, headers: { "x-cron-secret": "s" } }, res);
  return out;
}
const types = () => S.ledger.map(r => r.transaction_type).sort();
const heartbeatWrites = () => S.writes.filter(w => w.table === "ecosystem_heartbeat");

beforeAll(async () => {
  vi.stubEnv("VITE_SUPABASE_URL", DB);
  vi.stubEnv("SUPABASE_SERVICE_KEY", "k");
  vi.stubEnv("CRON_SECRET", "s");
  vi.stubEnv("PUSHOVER_API_TOKEN", "");
  vi.stubEnv("ETRADE_CONSUMER_KEY", "c");
  vi.stubEnv("ETRADE_CONSUMER_SECRET", "c");
  vi.stubGlobal("fetch", fakeFetch);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  handler = (await import("../api/auto-import.js")).default;
});
beforeEach(() => { reset(); vi.setSystemTime(new Date(NOW)); });
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

// ── Classification ──────────────────────────────────────────────────────────
describe("classifySchwabCash", () => {
  const c = (type, netAmount, description = "") => classifySchwabCash({ type, netAmount, description });

  it("money paid out is a WITHDRAWAL", () => {
    expect(c("CASH_DISBURSEMENT", -500, "Tfr TEST BANK")).toBe("WITHDRAWAL");
  });
  it("a positive disbursement is not guessed at", () => {
    expect(c("CASH_DISBURSEMENT", 500)).toBe("OTHER");
  });
  it("Schwab bank interest is INTEREST", () => {
    expect(c("DIVIDEND_OR_INTEREST", 0.3, "SCHWAB1 INT 06/29-07/29")).toBe("INTEREST");
    expect(c("DIVIDEND_OR_INTEREST", 1, "BOND INTEREST")).toBe("INTEREST");
  });
  it("a company payment is a DIVIDEND, including names containing INT", () => {
    expect(c("DIVIDEND_OR_INTEREST", 20, "EXAMPLE CORP")).toBe("DIVIDEND");
    expect(c("DIVIDEND_OR_INTEREST", 20, "INTEL CORP")).toBe("DIVIDEND");
    expect(c("DIVIDEND_OR_INTEREST", 20, "INTL BUSINESS MACHINES")).toBe("DIVIDEND");
  });
  it("tax taken out is TAX_WITHHOLDING; other negatives stay OTHER", () => {
    expect(c("DIVIDEND_OR_INTEREST", -3, "FOREIGN TAX PAID")).toBe("TAX_WITHHOLDING");
    expect(c("DIVIDEND_OR_INTEREST", -3, "EXAMPLE CORP")).toBe("OTHER");
  });
  it("leaves every other type to the existing mapping", () => {
    expect(c("JOURNAL", 10)).toBeNull();
    expect(c("TRADE", -10)).toBeNull();
  });
});

// ── De-duplication ──────────────────────────────────────────────────────────
describe("selectUnrecordedLedgerRows", () => {
  const row = (id, extra = {}) => ({
    schwab_transaction_id: id, symbol: "CASH", transaction_type: "WITHDRAWAL",
    net_amount: -1000, trade_date: "2026-07-15T14:00:00.000Z", account: "Schwab 0000", ...extra,
  });

  it("skips a recorded id", () => {
    expect(selectUnrecordedLedgerRows([row("1")], [row("1")])).toEqual([]);
  });
  it("keeps both of two identical withdrawals on the same day", () => {
    expect(selectUnrecordedLedgerRows([row("1"), row("2")], [])).toHaveLength(2);
  });
  it("keeps the second identical withdrawal when the first is already recorded", () => {
    const out = selectUnrecordedLedgerRows([row("1"), row("2")], [row("1")]);
    expect(out.map(r => r.schwab_transaction_id)).toEqual(["2"]);
  });
  it("treats a reissued id as the same record", () => {
    expect(selectUnrecordedLedgerRows([row("new")], [row("old")])).toEqual([]);
  });
  it("lets a row without an id account for one record only", () => {
    expect(selectUnrecordedLedgerRows([row("1"), row("2")], [row(null)])).toHaveLength(1);
  });
  it("only buys and sells wait for assignment matching", () => {
    expect(isTradeRow({ transaction_type: "BUY" })).toBe(true);
    expect(isTradeRow({ transaction_type: "SELL" })).toBe(true);
    expect(isTradeRow({ transaction_type: "WITHDRAWAL" })).toBe(false);
  });
});

// ── The importer ────────────────────────────────────────────────────────────
describe("auto-import — the ledger does not depend on option activity", () => {
  it("saves withdrawal, dividend, interest, journal and a stock buy with no option trade", async () => {
    S.schwab = [withdrawal(1), dividend(2), interest(3), cash(4, "JOURNAL", 10, "2026-07-15T14:30:00.000Z", "FUNDS RECEIVED"), stockTrade(5, -500, 100)];
    const out = await run();
    expect(out.equityImported).toBe(5);
    expect(types()).toEqual(["BUY", "DIVIDEND", "INTEREST", "TRANSFER", "WITHDRAWAL"]);
  });

  it("stores cash rows without a fake quantity, price or currency symbol", async () => {
    S.schwab = [withdrawal(1)];
    await run();
    expect(S.ledger[0]).toMatchObject({ symbol: "CASH", asset_type: "CASH", quantity: null, price: null, net_amount: -1000 });
  });

  it("leaves the heartbeat alone when there is no new option record", async () => {
    S.schwab = [withdrawal(1), stockTrade(5, -500, 100)];
    await run();
    expect(heartbeatWrites()).toHaveLength(0);
  });

  it("still moves the heartbeat on a run with a new option record, and saves the ledger too", async () => {
    S.schwab = [withdrawal(1), optionOpen(100)];
    const out = await run();
    expect(out.committed).toBe(1);
    expect(types()).toEqual(["WITHDRAWAL"]);
    expect(heartbeatWrites()).toHaveLength(1);
    expect(S.heartbeat).toBe(NOW);
  });

  it("saves a record from long before the last option run", async () => {
    S.schwab = [withdrawal(1, "2026-06-25T14:00:00.000Z")]; // 20 days ago
    S.heartbeat = "2026-07-15T14:55:00.000Z";
    await run();
    expect(types()).toEqual(["WITHDRAWAL"]);
  });

  it("writes nothing the second time", async () => {
    S.schwab = [withdrawal(1), dividend(2), stockTrade(5, -500, 100)];
    await run();
    S.writes = [];
    const out = await run();
    expect(S.writes).toEqual([]);
    expect(out.reason).toBe("no new transactions");
    expect(new Set(S.ledger.map(r => r.schwab_transaction_id)).size).toBe(S.ledger.length);
  });

  it("does not duplicate ETrade rows when ETrade reissues its ids", async () => {
    S.etrade = [etradeDividend(900)];
    await run();
    S.etradeIdSuffix = "-again";
    await run();
    expect(S.ledger).toHaveLength(1);
  });

  it("a failed Schwab request loses nothing once Schwab recovers", async () => {
    S.schwab = [withdrawal(1)];
    S.schwabDown = true;
    await run();
    expect(S.ledger).toHaveLength(0);
    S.schwabDown = false;
    S.heartbeat = "2026-07-27T14:00:00.000Z"; // option runs carried on meanwhile
    vi.setSystemTime(new Date("2026-07-27T15:00:00.000Z"));
    await run();
    expect(types()).toEqual(["WITHDRAWAL"]);
  });

  it("saves nothing if the recorded rows cannot be read", async () => {
    S.schwab = [withdrawal(1)];
    S.ledgerLookupDown = true;
    await run();
    expect(S.writes).toEqual([]);
  });
});

describe("auto-import — assignment handling on a day with no option record", () => {
  const openPut = extra => ({ id: 1, stock: "XYZ", type: "Put", opt_type: "STO", status: "Open", strike: 100, qty: 1, expires: "2026-07-14", account: "Schwab 0000", premium: 150, date_exec: "2026-06-20", ...extra });

  it("links a stock buy at the strike to its put, with a single ledger row", async () => {
    S.contracts = [openPut()];
    S.schwab = [stockTrade(5, -10000, 100)];
    await run();
    expect(S.contracts[0]).toMatchObject({ status: "Closed", close_method: "assigned" });
    expect(S.ledger).toHaveLength(1);
    expect(S.ledger[0].contract_id).toBe(1);
  });

  it("does not infer an assignment just because a stock trade arrived", async () => {
    // Past expiry and in the money, but the buy is unrelated
    S.contracts = [openPut({ stock: "ZZZ" })];
    S.schwab = [stockTrade(5, -500, 100)];
    await run();
    expect(S.contracts[0].status).toBe("Open");
  });
});
