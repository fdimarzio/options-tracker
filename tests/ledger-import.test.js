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
const BEFORE = "2026-07-15T14:00:00.000Z"; // where the option window starts
const reset = () => {
  S = {
    windows: { "auto-import": { agent_name: "auto-import", last_run_at: BEFORE, status: "ok" } },
    schwab: [], etrade: [], ledger: [], contracts: [], anomalies: [], writes: [], prices: {},
    down: new Set(), // names of the requests that currently fail
    pushes: [],      // notification titles
    etradeEmpty: false, etradeIdSuffix: "",
  };
};

const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => (body === "" ? "" : JSON.stringify(body)) });
const failed = () => reply({ message: "unavailable" }, 503);

async function fakeFetch(url, opts = {}) {
  const u = new URL(url);
  const q = decodeURIComponent(u.search);
  const method = opts.method || "GET";
  const body = typeof opts.body === "string" && /^[[{]/.test(opts.body) ? JSON.parse(opts.body) : null;

  if (u.host === "fake-db.invalid") {
    const table = u.pathname.replace("/rest/v1/", "");
    if (method !== "GET") S.writes.push({ method, table, body, query: q });
    if (table === "col_prefs") {
      if (q.includes("schwab_tokens")) return reply([{ cols: { accessToken: "t", accessTokenExpiresAt: Date.now() + 1e7 } }]);
      if (q.includes("etrade_tokens")) return reply([{ cols: { accessToken: "t", accessTokenSecret: "t" } }]);
      return reply([{ cols: S.prices }]);
    }
    if (table === "ecosystem_heartbeat") {
      if (method === "POST") {
        for (const row of [].concat(body)) S.windows[row.agent_name] = { ...S.windows[row.agent_name], ...row };
        return reply(null, 201);
      }
      if (S.down.has("windowLookup")) return failed();
      return reply(Object.values(S.windows));
    }
    if (table === "import_anomalies") {
      if (method === "POST") {
        if (S.down.has("anomalySave")) return failed();
        S.anomalies.push(body);
        return reply(null, 201);
      }
      return S.down.has("anomalyLookup") ? failed() : reply(S.anomalies);
    }
    if (table === "stock_transactions") {
      if (method === "POST") {
        // The real table: symbol, transaction_type and asset_type are NOT NULL.
        if (!body.symbol || !body.transaction_type || !body.asset_type) return reply({ code: "23502" }, 400);
        if (S.down.has("shareWrite") && body.contract_id) return failed();
        if (S.down.has("shareDuplicate") && body.contract_id) return reply({ code: "23505" }, 409);
        const clash = body.schwab_transaction_id && S.ledger.some(r => r.schwab_transaction_id === body.schwab_transaction_id);
        if (clash) return q.includes("on_conflict") ? reply([], 201) : reply({ code: "23505" }, 409);
        S.ledger.push(body);
        return reply([body], 201);
      }
      if (q.includes("contract_id=not.is.null")) return S.down.has("linkedLookup") ? failed() : reply(S.ledger.filter(r => r.contract_id));
      if (q.includes("contract_id=eq.")) return S.down.has("contractSharesLookup") ? failed() : reply(S.ledger.filter(r => q.includes(`contract_id=eq.${r.contract_id}&`)));
      return S.down.has("ledgerLookup") ? failed() : reply(S.ledger);
    }
    if (table === "contracts") {
      if (method === "POST") { const row = { id: S.contracts.length + 1, ...body }; S.contracts.push(row); return reply([row], 201); }
      if (method === "PATCH") {
        if (S.down.has("contractUpdate")) return failed();
        const id = +u.searchParams.get("id").replace("eq.", "");
        Object.assign(S.contracts.find(c => c.id === id) || {}, body);
        return reply([{}]);
      }
      const open = S.contracts.filter(c => c.status === "Open");
      // copies, as a real database would return them
      const rows = list => reply(list.map(c => ({ ...c })));
      if (q.includes("opt_type=eq.STO&status=eq.Open")) return S.down.has("openOptions") ? failed() : rows(open.filter(c => c.opt_type === "STO"));
      if (q.includes("opt_type=in.(STO,BTO,STC,BTC)")) return S.down.has("bookedLookup") ? failed() : rows(S.contracts);
      if (q.includes("opt_type=in.(STO,BTO)")) return S.down.has("assignmentMatch") ? failed() : rows(open);
      if (q.includes("notes=like")) return S.down.has("optionState") ? failed() : rows(S.contracts.filter(c => c.notes?.includes("tx:")));
      if (q.includes("schwab_transaction_id=not.is.null")) return rows(S.contracts.filter(c => c.schwab_transaction_id));
      if (q.includes("status=eq.Open")) return rows(open);
      return reply([]);
    }
    return reply([], method === "GET" ? 200 : 201);
  }

  if (u.host === "api.schwabapi.com") {
    if (u.pathname.endsWith("/accountNumbers")) return S.down.has("schwab") ? failed() : reply([{ accountNumber: "00000000", hashValue: "H" }]);
    if (u.pathname.endsWith("/transactions")) {
      const from = Date.parse(u.searchParams.get("startDate"));
      const to = Date.parse(u.searchParams.get("endDate"));
      const isLedger = Date.now() - from > 29 * 86400000;
      if (S.down.has(isLedger ? "schwabLedger" : "schwabOptions")) return failed();
      return reply(S.schwab.filter(x => Date.parse(x.time) >= from && Date.parse(x.time) <= to));
    }
    return reply({});
  }

  if (u.host === "api.etrade.com") {
    if (S.down.has("etrade")) return reply({ Error: { message: "token expired" } }, 401);
    if (u.pathname.endsWith("/accounts/list")) return reply({ AccountListResponse: { Accounts: { Account: [{ accountId: "227156917", accountIdKey: "K" }] } } });
    if (S.etradeEmpty) return reply("", 204);
    const s = u.searchParams.get("startDate"); // MMDDYYYY
    const from = Date.parse(`${s.slice(4)}-${s.slice(0, 2)}-${s.slice(2, 4)}T00:00:00Z`);
    return reply({ TransactionListResponse: { Transaction: S.etrade
      .filter(x => x.transactionDate >= from)
      .map(x => ({ ...x, transactionId: `${x.transactionId}${S.etradeIdSuffix}` })) } });
  }

  if (u.host === "api.pushover.net") { S.pushes.push(body.title); return reply({}); }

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

const optionRecord = (id, netAmount, effect, putCall, strike, expiry = "2026-08-21", time = "2026-07-15T14:50:00.000Z") => ({
  activityId: id, type: "TRADE", netAmount, time, tradeDate: time, description: "",
  transferItems: [{ instrument: { assetType: "OPTION", underlyingSymbol: "QRS", putCall, strikePrice: strike, expirationDate: expiry }, amount: 1, positionEffect: effect }],
});
const unmatchedClose = id => optionRecord(id, -50, "CLOSING", "CALL", 130);
const expiryNotice = id => optionRecord(id, 0, "CLOSING", "CALL", 110);
const unparsedTrade = id => ({
  activityId: id, type: "TRADE", netAmount: -100, time: "2026-07-15T14:30:00.000Z", tradeDate: "2026-07-15T14:30:00.000Z", description: "",
  transferItems: [{ instrument: { assetType: "CURRENCY", symbol: "CURRENCY_USD" }, amount: -100 }],
});
const etradeOption = (id, transactionType = "Sold Short", amount = 80) => ({
  transactionId: id, transactionType, amount, accountId: "227156917", transactionDate: Date.parse("2026-07-15T14:50:00Z"),
  brokerage: { quantity: 1, product: { securityType: "OPTN", symbol: "TUV", callPut: "CALL", strikePrice: 50, expiryYear: 26, expiryMonth: 8, expiryDay: 21 } },
});
const openPut = extra => ({ id: 1, stock: "XYZ", type: "Put", opt_type: "STO", status: "Open", strike: 100, qty: 1, expires: "2026-07-14", account: "Schwab 0000", premium: 150, date_exec: "2026-06-20", ...extra });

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
const dataWrites = () => S.writes.filter(w => w.table !== "ecosystem_heartbeat");
const windowOf = name => S.windows[name]?.last_run_at;
const status = () => S.windows["auto-import"].status;
const expectNoWindowMoved = () => {
  expect(windowOf("auto-import")).toBe(BEFORE);
  expect(windowOf("auto-import-schwab")).toBeUndefined();
  expect(windowOf("auto-import-etrade")).toBeUndefined();
};
const expectAllWindowsAt = time => {
  for (const name of ["auto-import", "auto-import-schwab", "auto-import-etrade"]) expect(windowOf(name)).toBe(time);
};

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
    expectAllWindowsAt(NOW);
  });

  it("saves a record from long before the last option run", async () => {
    S.schwab = [withdrawal(1, "2026-06-25T14:00:00.000Z")]; // 20 days ago
    S.windows["auto-import"].last_run_at = "2026-07-15T14:55:00.000Z";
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
    S.down.add("schwab");
    await run();
    expect(S.ledger).toHaveLength(0);
    S.down.clear();
    S.windows["auto-import"].last_run_at = "2026-07-27T14:00:00.000Z"; // option runs carried on meanwhile
    vi.setSystemTime(new Date("2026-07-27T15:00:00.000Z"));
    await run();
    expect(types()).toEqual(["WITHDRAWAL"]);
  });

  it("saves nothing if the recorded rows cannot be read", async () => {
    S.schwab = [withdrawal(1)];
    S.down.add("ledgerLookup");
    const out = await run();
    expect(dataWrites()).toEqual([]);
    expect(out.failures).toEqual(["ledger lookup"]);
    expect(out.reason).toBeUndefined();
    expectNoWindowMoved();
  });
});

describe("auto-import — assignment handling on a day with no option record", () => {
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

// ── Failures ────────────────────────────────────────────────────────────────
// A failed read is not an empty result, and a window only moves past work that
// succeeded.

describe("auto-import — assignment lookup failure", () => {
  const assignedBuy = () => { S.contracts = [openPut()]; S.schwab = [stockTrade(5, -10000, 100)]; };

  for (const [what, name] of [["open options", "openOptions"], ["linked share rows", "linkedLookup"]]) {
    it(`${what}: saves no stock trade, closes nothing, then links it on the next run`, async () => {
      assignedBuy();
      S.down.add(name);
      const out = await run();
      expect(out.failures).toEqual(["assignment lookup"]);
      expect(S.ledger).toEqual([]);
      expect(S.contracts[0].status).toBe("Open");
      expect(status()).toBe("error");
      expectNoWindowMoved();

      S.down.clear();
      await run();
      expect(S.ledger).toHaveLength(1);
      expect(S.ledger[0].contract_id).toBe(1);
      expect(S.contracts[0]).toMatchObject({ status: "Closed", close_method: "assigned" });
      expect(status()).toBe("ok");
    });
  }

  it("on a day with option activity: commits the options and cash, holds the trade and the window", async () => {
    assignedBuy();
    S.schwab.push(withdrawal(1), optionOpen(100));
    S.down.add("openOptions");
    const out = await run();
    expect(out.committed).toBe(1);
    expect(types()).toEqual(["WITHDRAWAL"]);
    expect(S.contracts[0].status).toBe("Open");
    expectNoWindowMoved();

    S.down.clear();
    const second = await run();
    expect(second.committed).toBe(0); // the option is not committed twice
    expect(S.contracts.filter(c => c.stock === "QRS")).toHaveLength(1);
    expect(S.ledger.filter(r => r.transaction_type === "BUY")).toHaveLength(1);
    expect(S.contracts[0].status).toBe("Closed");
  });

  it("assignment notice: a failed match is retried, not filed as 'no matching contract'", async () => {
    S.contracts = [{ id: 1, stock: "TUV", type: "Call", opt_type: "STO", status: "Open", strike: 50, qty: 1, expires: "2026-08-21", account: "ETrade 6917", premium: 80, date_exec: "2026-07-01" }];
    S.etrade = [etradeOption(900, "Option Assigned", 0)];
    S.down.add("assignmentMatch");
    const out = await run();
    expect(out.failures).toEqual(["assignment"]);
    expect(S.anomalies).toEqual([]);
    expect(S.contracts[0].status).toBe("Open");
    expectNoWindowMoved();

    S.down.clear();
    await run();
    expect(S.contracts[0]).toMatchObject({ status: "Closed", close_method: "assigned" });
    expectAllWindowsAt(NOW);
  });

  it("inferred assignment: a failed share lookup leaves the contract open", async () => {
    S.contracts = [openPut()];
    S.prices = { XYZ: { currentPrice: 90 } };
    S.schwab = [optionOpen(100)];
    S.down.add("contractSharesLookup");
    await run();
    expect(S.contracts[0].status).toBe("Open");
    expect(S.ledger).toEqual([]);
    expectNoWindowMoved();
  });

  it("a failed share write reopens the contract, so the next run can link the trade", async () => {
    assignedBuy();
    S.down.add("shareWrite");
    await run();
    expect(S.contracts[0]).toMatchObject({ status: "Open", close_date: null, profit: null });
    expect(S.ledger).toEqual([]);

    S.down.clear();
    await run();
    expect(S.ledger).toHaveLength(1);
    expect(S.ledger[0].contract_id).toBe(1);
    expect(S.contracts[0].status).toBe("Closed");
  });

  it("a duplicate share row (overlapping run) does not reopen the contract", async () => {
    assignedBuy();
    S.down.add("shareDuplicate");
    const out = await run();
    expect(S.contracts[0].status).toBe("Closed");
    expect(out.failures).toBeUndefined();
  });

  it("a failed window lookup stops the run instead of assuming there is no window", async () => {
    S.schwab = [optionOpen(100)];
    S.down.add("windowLookup");
    const out = await run();
    expect(out.error).toMatch(/window lookup failed/);
    expect(dataWrites()).toEqual([]);
    expectNoWindowMoved();
  });

  it("a failed check of already-applied records applies no option record at all", async () => {
    S.schwab = [optionOpen(100), withdrawal(1)];
    S.down.add("optionState");
    const out = await run();
    expect(out.committed).toBe(0);
    expect(S.contracts).toEqual([]);
    expect(types()).toEqual(["WITHDRAWAL"]);
    expectNoWindowMoved();
  });
});

describe("auto-import — anomaly query failure", () => {
  for (const name of ["anomalyLookup", "anomalySave"]) {
    it(`${name} fails with an option record: window held, then saved and advanced`, async () => {
      S.schwab = [unmatchedClose(200)];
      S.down.add(name);
      const out = await run();
      expect(out.failures).toHaveLength(1);
      expect(S.anomalies).toEqual([]);
      expect(status()).toBe("error");
      expectNoWindowMoved();

      S.down.clear();
      await run();
      expect(S.anomalies).toHaveLength(1);
      expect(status()).toBe("ok");
      expectAllWindowsAt(NOW);
    });
  }

  it("fails on a run with no option record: no 500, no window moves, cash still saved", async () => {
    S.schwab = [unparsedTrade(300), withdrawal(1)];
    S.down.add("anomalyLookup");
    const out = await run();
    expect(out.ok).toBe(true);
    expect(out.failures).toEqual(["anomaly lookup"]);
    expect(types()).toEqual(["WITHDRAWAL"]);
    expectNoWindowMoved();
  });

  it("holding the window does not apply an expiry a second time", async () => {
    S.contracts = [{ id: 1, stock: "QRS", type: "Call", opt_type: "STO", status: "Open", strike: 110, qty: 1, expires: "2026-08-21", account: "Schwab 0000", premium: 100, date_exec: "2026-07-01", notes: "Partial fill merged: 1 @ $50 on 2026-07-01 (tx: 55)" }];
    S.schwab = [expiryNotice(201), unmatchedClose(200)];
    S.down.add("anomalyLookup");
    await run();
    expect(S.contracts[0].status).toBe("Closed");
    expect(S.contracts[0].notes).toContain("(tx: 55)"); // earlier marker kept
    expect(S.contracts[0].notes).toContain("(tx: 201)");

    S.down.clear();
    const out = await run();
    expect(out.committed).toBe(0);
    expect(S.anomalies.map(a => a.anomaly_type)).toEqual(["unmatched_close"]);
  });
});

describe("auto-import — broker failure during import", () => {
  it("Schwab down: only E*TRADE's window moves, and Schwab's record is picked up later", async () => {
    S.schwab = [optionOpen(100)];
    S.etrade = [etradeOption(900)];
    S.down.add("schwab");
    const out = await run();
    expect(out.brokerDown).toEqual(["schwab"]);
    expect(out.committed).toBe(1);
    expect(windowOf("auto-import-etrade")).toBe(NOW);
    expect(windowOf("auto-import-schwab")).toBe(BEFORE);

    S.down.clear();
    vi.setSystemTime(new Date("2026-07-15T15:30:00.000Z"));
    const second = await run();
    expect(second.committed).toBe(1);
    expect(S.contracts.map(c => c.stock).sort()).toEqual(["QRS", "TUV"]);
    expect(windowOf("auto-import-schwab")).toBe("2026-07-15T15:30:00.000Z");
  });

  it("only the Schwab option request fails: its window stays", async () => {
    S.etrade = [etradeOption(900)];
    S.down.add("schwabOptions");
    await run();
    expect(windowOf("auto-import-schwab")).toBe(BEFORE);
    expect(windowOf("auto-import-etrade")).toBe(NOW);
  });

  it("E*TRADE down: only Schwab's window moves", async () => {
    S.schwab = [optionOpen(100)];
    S.down.add("etrade");
    await run();
    expect(windowOf("auto-import-etrade")).toBe(BEFORE);
    expect(windowOf("auto-import-schwab")).toBe(NOW);
  });

  it("an empty E*TRADE reply (204) is not a failure", async () => {
    S.schwab = [optionOpen(100)];
    S.etradeEmpty = true;
    const out = await run();
    expect(out.brokerDown).toBeUndefined();
    expectAllWindowsAt(NOW);
  });

  for (const name of ["schwab", "schwabLedger"]) {
    it(`no assignment is inferred while Schwab's records are unread (${name})`, async () => {
      S.contracts = [openPut()];
      S.prices = { XYZ: { currentPrice: 90 } };
      S.etrade = [etradeOption(900)];
      S.down.add(name);
      await run();
      expect(S.contracts[0].status).toBe("Open");
    });
  }
});

describe("auto-import — runs with no option activity", () => {
  it("writes nothing when there is nothing at all", async () => {
    const out = await run();
    expect(S.writes).toEqual([]);
    expect(out.reason).toBe("no new transactions");
  });

  it("clears an earlier error status without moving the window", async () => {
    S.windows["auto-import"].status = "error";
    await run();
    expect(status()).toBe("ok");
    expectNoWindowMoved();
  });

  it("imports cash successfully", async () => {
    S.schwab = [withdrawal(1), dividend(2), interest(3)];
    const out = await run();
    expect(out.equityImported).toBe(3);
    expect(types()).toEqual(["DIVIDEND", "INTEREST", "WITHDRAWAL"]);
    expect(out.failures).toBeUndefined();
    expectNoWindowMoved();
  });

  it("imports stock buys and sells successfully, open options or not", async () => {
    S.contracts = [openPut({ stock: "ZZZ" })];
    S.schwab = [stockTrade(5, -500, 100), stockTrade(6, 300, 100)];
    const out = await run();
    expect(out.equityImported).toBe(2);
    expect(types()).toEqual(["BUY", "SELL"]);
    expect(out.failures).toBeUndefined();
    expect(S.contracts[0].status).toBe("Open");
  });
});

describe("auto-import — alerting on a held import", () => {
  beforeEach(() => { vi.stubEnv("PUSHOVER_API_TOKEN", "t"); vi.stubEnv("PUSHOVER_USER_KEY", "u"); });
  afterAll(() => { vi.stubEnv("PUSHOVER_API_TOKEN", ""); vi.stubEnv("PUSHOVER_USER_KEY", ""); });

  it("alerts once per failure streak, not on every retry", async () => {
    S.contracts = [openPut()];
    S.schwab = [stockTrade(5, -10000, 100)];
    S.down.add("openOptions");
    await run();
    await run();
    await run();
    expect(S.pushes).toEqual(["⚠ Auto-Import Incomplete"]);
  });

  it("a run that crashes repeatedly also alerts once", async () => {
    S.contracts = [{ id: 1, stock: "QRS", type: "Call", opt_type: "STO", status: "Open", strike: 110, qty: 1, expires: "2026-08-21", account: "Schwab 0000", premium: 100, date_exec: "2026-07-01" }];
    S.schwab = [expiryNotice(201)];
    S.down.add("contractUpdate");
    await run();
    await run();
    expect(S.pushes).toEqual(["❌ Auto-Import Failed"]);
    expectNoWindowMoved();
  });
});

describe("auto-import — records with no symbol", () => {
  // The shape of E*TRADE's documented cash transfer: empty product, zero quantity
  const bare = (id, transactionType = "Transfer", { amount = -1000, quantity = 0, product = {} } = {}) => ({
    transactionId: id, transactionType, amount, accountId: "227156917", description: "ACH TEST",
    transactionDate: Date.parse("2026-07-14T16:00:00Z"),
    brokerage: { product, quantity, price: 0, fee: 0, settlementCurrency: "USD" },
  });
  const shapes = { "empty product": {}, "blank product": "", "missing product": null };
  const savedAsCash = ["Dividend", "Interest", "Transfer", "Journal", "Wire", "Contribution", "Distribution", "Fee", "Tax", "Other"];

  for (const type of savedAsCash) {
    for (const [shape, product] of Object.entries(shapes)) {
      it(`ETrade ${type} with ${shape} is saved as cash and holds nothing`, async () => {
        S.etrade = [bare(1, type, { product })];
        const out = await run();
        expect(out.failures).toBeUndefined();
        expect(S.ledger).toHaveLength(1);
        expect(S.ledger[0]).toMatchObject({ symbol: "CASH", asset_type: "CASH", quantity: null, price: null, net_amount: -1000 });
        expect(S.anomalies).toHaveLength(0);
      });
    }
  }

  it("saves a transfer with no brokerage block at all", async () => {
    const record = bare(1);
    delete record.brokerage;
    S.etrade = [record];
    expect((await run()).failures).toBeUndefined();
    expect(S.ledger[0]).toMatchObject({ symbol: "CASH", asset_type: "CASH" });
  });

  it("no longer holds the option windows", async () => {
    S.etrade = [bare(1), etradeOption(2)];
    const out = await run();
    expect(out.failures).toBeUndefined();
    expect(out.committed).toBe(1);
    expectAllWindowsAt(NOW);
  });

  it("does not store the transfer twice when ETrade re-posts it under a new id", async () => {
    S.etrade = [bare(1)];
    await run();
    S.etradeIdSuffix = "9";
    await run();
    expect(S.ledger).toHaveLength(1);
  });

  it("keeps two identical transfers from the same day", async () => {
    S.etrade = [bare(1), bare(2)];
    await run();
    expect(S.ledger).toHaveLength(2);
  });

  for (const [type, quantity] of [["Bought", 10], ["Sold", -10], ["Bought", 0], ["Transfer", 25], ["Other", 0.5]]) {
    it(`sends an ETrade ${type} of ${quantity} shares with no symbol to review, not the ledger`, async () => {
      S.etrade = [bare(1, type, { quantity })];
      const out = await run();
      expect(out.failures).toBeUndefined();
      expect(S.ledger).toHaveLength(0);
      expect(S.anomalies).toHaveLength(1);
      // qty is an integer column, so a fractional share count must stay out of it
      expect(S.anomalies[0]).toMatchObject({ anomaly_type: "equity_trade_unparsed", qty: 0, premium: -1000 });
      expect(S.anomalies[0].raw.brokerage.quantity).toBe(quantity);
    });
  }

  it("flags a second symbol-less share record the same day, and each one only once", async () => {
    S.etrade = [bare(1, "Sold", { amount: 500, quantity: 5 })];
    await run();
    S.etrade.push(bare(2, "Sold", { amount: 700, quantity: 7 }));
    await run();
    await run();
    expect(S.anomalies.map(a => a.premium)).toEqual([500, 700]);
  });

  it("leaves a record that has a symbol exactly as before", async () => {
    S.etrade = [etradeDividend(1)];
    await run();
    expect(S.ledger[0]).toMatchObject({ symbol: "ABC", asset_type: "EQ", transaction_type: "DIVIDEND" });
  });

  const schwabTypes = ["RECEIVE_AND_DELIVER", "ACH_RECEIPT", "ACH_DISBURSEMENT", "CASH_RECEIPT", "ELECTRONIC_FUND", "WIRE_OUT",
    "WIRE_IN", "JOURNAL", "MEMORANDUM", "MARGIN_CALL", "MONEY_MARKET", "SMA_ADJUSTMENT"];
  for (const type of schwabTypes) {
    it(`Schwab ${type} with no symbol is saved as cash, or reviewed if a security moved`, async () => {
      const record = (id, transferItems) => ({ ...cash(id, type, -5, "2026-07-15T14:30:00.000Z", "TEST"), transferItems });
      S.schwab = [
        record(1, []),
        record(2, [{ instrument: { assetType: "CURRENCY" }, amount: -5 }]),
        record(3, [{ instrument: { assetType: "EQUITY" }, amount: 2 }]),
      ];
      const out = await run();
      expect(out.failures).toBeUndefined();
      expect(S.ledger.map(r => [r.schwab_transaction_id, r.symbol, r.asset_type, r.quantity])).toEqual([["1", "CASH", "CASH", null], ["2", "CASH", "CASH", null]]);
      expect(S.anomalies.map(a => a.schwab_transaction_id)).toEqual(["3"]);
    });
  }

  it("sends a Schwab trade whose share leg has no symbol to review", async () => {
    S.schwab = [{ ...stockTrade(1, -500, 100), transferItems: [{ instrument: { assetType: "EQUITY" }, amount: 5, price: 100 }] }];
    const out = await run();
    expect(out.failures).toBeUndefined();
    expect(S.ledger).toHaveLength(0);
    expect(S.anomalies[0]).toMatchObject({ anomaly_type: "equity_trade_unparsed", premium: -500 });
    expect(S.anomalies[0].notes).toContain("5 shares");
  });
});

describe("auto-import — split fills and ETrade's posted copies", () => {
  // ETrade sends a fill with postDate 0, then again once posted, under a new id
  const fill = (id, transactionType, quantity, amount, postDate = 0) => ({
    transactionId: id, transactionType, amount, accountId: "227156917", postDate,
    transactionDate: Date.parse("2026-07-15T14:50:00Z"),
    brokerage: { quantity, product: { securityType: "OPTN", symbol: "TUV", callPut: "CALL", strikePrice: 50, expiryYear: 26, expiryMonth: 8, expiryDay: 21 } },
  });
  const POSTED = Date.parse("2026-07-16T07:00:00Z");
  const close = (id, qty, amount, postDate) => fill(id, "Bought To Cover", qty, -amount, postDate);
  const lot = extra => ({ id: 1, stock: "TUV", type: "Call", opt_type: "STO", status: "Open", strike: 50, qty: 3, premium: 300,
    expires: "2026-08-21", account: "ETrade 6917", date_exec: "2026-07-10", schwab_transaction_id: "etrade_open", ...extra });
  const lots = () => S.contracts.filter(c => c.opt_type === "STO").map(c => [c.qty, c.status, c.cost_to_close ?? null]);
  const closers = () => S.contracts.filter(c => c.opt_type === "BTC").map(c => [c.qty, c.premium]);

  it("closes the remaining lot with the second fill and keeps one closing row", async () => {
    S.contracts = [lot()];
    S.etrade = [close(11, 1, 7), close(12, 2, 14)];
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [2, "Closed", 14]]);
    expect(closers()).toEqual([[3, -21]]);
    await run();
    expect(closers()).toEqual([[3, -21]]);
  });

  it("closes both lots when the two fills close two separate positions", async () => {
    S.contracts = [lot({ qty: 1, premium: 100 }), lot({ id: 2, qty: 2, premium: 200, schwab_transaction_id: "etrade_open2" })];
    S.etrade = [close(11, 1, 7), close(12, 2, 14)];
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [2, "Closed", 14]]);
  });

  it("handles three fills of one order", async () => {
    S.contracts = [lot()];
    S.etrade = [close(11, 1, 7), close(12, 1, 8), close(13, 1, 9)];
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [1, "Closed", 8], [1, "Closed", 9]]);
    expect(closers()).toEqual([[3, -24]]);
  });

  const orders = { "first fill first": [0, 1], "second fill first": [1, 0] };
  for (const [name, order] of Object.entries(orders)) {
    for (const provisionalStillSent of [true, false]) {
      it(`ignores the posted copies (${name}, provisional ${provisionalStillSent ? "still sent" : "replaced"})`, async () => {
        S.contracts = [lot({ qty: 5, premium: 500 })]; // two contracts must stay open
        const provisional = [close(11, 1, 7), close(12, 2, 14)];
        S.etrade = [...provisional];
        await run();
        const after = JSON.stringify(S.contracts);
        const posted = order.map(i => close(51 + i, [1, 2][i], [7, 14][i], POSTED));
        S.etrade = [...(provisionalStillSent ? provisional : []), ...posted];
        await run();
        expect(JSON.stringify(S.contracts)).toBe(after);
        expect(S.anomalies).toHaveLength(0);
      });
    }
  }

  it("does not open the position again when the opening fill's posted copy arrives after a partial close", async () => {
    S.etrade = [fill(10, "Sold Short", -3, 300)];
    await run();
    S.etrade.push(close(11, 1, 7));
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [2, "Open", null]]);
    S.etrade.push(fill(50, "Sold Short", -3, 300, POSTED));
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [2, "Open", null]]);
  });

  it("imports a posted fill that was never seen before", async () => {
    S.contracts = [lot()];
    S.etrade = [close(51, 3, 21, POSTED)];
    await run();
    expect(lots()).toEqual([[3, "Closed", 21]]);
  });

  it("imports the extra fill when posted records outnumber what is booked", async () => {
    S.contracts = [lot()];
    S.etrade = [close(11, 1, 7)];
    await run();
    S.etrade = [close(51, 1, 7, POSTED), close(52, 1, 8, POSTED)]; // one copy, one never seen
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [1, "Closed", 8], [1, "Open", null]]);
  });

  // Existing behaviour, unchanged here: a record identical to a booked row is dropped
  it("still drops a later fill identical in quantity and amount to a booked one", async () => {
    S.contracts = [lot()];
    S.etrade = [close(11, 1, 7)];
    await run();
    S.etrade.push(close(12, 1, 7));
    await run();
    expect(lots()).toEqual([[1, "Closed", 7], [2, "Open", null]]);
  });

  it("applies nothing and holds the window when booked fills cannot be read", async () => {
    S.contracts = [lot()];
    S.etrade = [close(51, 1, 7, POSTED)];
    S.down.add("bookedLookup");
    const out = await run();
    expect(out.failures).toContain("option state lookup");
    expect(lots()).toEqual([[3, "Open", null]]);
    expectNoWindowMoved();
  });

  // A bought option's premium is a debit. The database derives profit as premium +
  // cost_to_close for BTO, so both lots of a partial close must stay negative.
  describe("partial close of a bought option", () => {
    const bought = () => lot({ opt_type: "BTO", premium: -300 });
    const sell = (id, qty, amount) => fill(id, "Sold To Close", qty, amount);
    const rows = () => S.contracts.filter(c => c.opt_type === "BTO").map(c => [c.qty, c.status, c.premium, c.cost_to_close ?? null, c.profit ?? null]);
    const partly = async () => {
      S.contracts = [bought()];
      S.etrade = [sell(11, 1, 50)];
      await run();
    };

    it("keeps both lots negative", async () => {
      await partly();
      expect(rows()).toEqual([[1, "Closed", -100, 50, -50], [2, "Open", -200, null, null]]);
    });

    it("books a loss when the remaining lot is later sold for less than it cost", async () => {
      await partly();
      S.etrade.push(sell(12, 2, 20));
      await run();
      expect(rows()[1]).toEqual([2, "Closed", -200, 20, -180]);
    });

    it("books the same result when both fills arrive together", async () => {
      S.contracts = [bought()];
      S.etrade = [sell(11, 1, 50), sell(12, 2, 20)];
      await run();
      expect(rows()).toEqual([[1, "Closed", -100, 50, -50], [2, "Closed", -200, 20, -180]]);
    });

    for (const [name, type] of [["expires worthless", "Option Expired"], ["is exercised", "Option Assigned"]]) {
      it(`books the remaining premium as a loss when the lot ${name}`, async () => {
        await partly();
        S.etrade.push(fill(13, type, 2, 0));
        await run();
        expect(rows()[1]).toEqual([2, "Closed", -200, 0, -200]);
      });
    }

    it("leaves a sold option's premium positive on both lots", async () => {
      S.contracts = [lot()];
      S.etrade = [close(11, 1, 7)];
      await run();
      expect(S.contracts.filter(c => c.opt_type === "STO").map(c => [c.premium, c.profit ?? null])).toEqual([[100, 93], [200, null]]);
    });
  });
});
