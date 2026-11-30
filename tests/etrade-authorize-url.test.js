// tests/etrade-authorize-url.test.js
// The E*TRADE approval link put the OAuth request token into the query string UNENCODED. Tokens are
// base64-like; an unencoded "+" is read as a space, so E*TRADE receives a different token.
// Runs the REAL api/etrade.js "auth" step against a stubbed network (no live E*TRADE calls).
// Run: npx vitest run tests/etrade-authorize-url.test.js

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildEtradeAuthorizeUrl } from "../api/_lib/etradeAuthorizeUrl.js";

const AWKWARD = "ab+cd/ef+gh==";

describe("buildEtradeAuthorizeUrl", () => {
  it("positive — the token E*TRADE decodes is exactly the token it issued, even with + / =", () => {
    const u = new URL(buildEtradeAuthorizeUrl("KEY123", AWKWARD));
    expect(u.origin + u.pathname).toBe("https://us.etrade.com/e/t/etws/authorize");
    expect(u.searchParams.get("token")).toBe(AWKWARD);
    expect(u.searchParams.get("key")).toBe("KEY123");
  });

  it("positive — no raw + / = remains in the token parameter", () => {
    const raw = buildEtradeAuthorizeUrl("KEY123", AWKWARD).split("&token=")[1];
    expect(raw).not.toMatch(/[+/=]/);
    expect(raw).toBe("ab%2Bcd%2Fef%2Bgh%3D%3D");
  });

  it("control — the OLD unencoded link corrupts a token containing + (this test shows the defect is real)", () => {
    const old = new URL(`https://us.etrade.com/e/t/etws/authorize?key=KEY123&token=${AWKWARD}`);
    expect(old.searchParams.get("token")).not.toBe(AWKWARD);
    expect(old.searchParams.get("token")).toContain(" ");
  });

  it("edge — a plain alphanumeric token is unchanged", () => {
    expect(buildEtradeAuthorizeUrl("K", "abc123")).toBe("https://us.etrade.com/e/t/etws/authorize?key=K&token=abc123");
  });
});

describe("api/etrade.js action=auth — the real sign-in step", () => {
  let handler, saved;
  const run = async () => {
    let html = "", status = null;
    const res = { setHeader() {}, status(c) { status = c; return this; }, send(b) { html = String(b); return this; }, json(b) { html = JSON.stringify(b); return this; }, end() { return this; } };
    await handler({ method: "GET", query: { action: "auth" }, headers: {} }, res);
    return { status, html };
  };

  beforeAll(async () => {
    process.env.VITE_SUPABASE_URL = "https://fake.supabase.co";
    process.env.VITE_SUPABASE_ANON_KEY = "anon";
    process.env.SUPABASE_SERVICE_KEY = "svc";
    process.env.ETRADE_CONSUMER_KEY = "CONSUMERKEY";
    process.env.ETRADE_CONSUMER_SECRET = "secret";
    ({ default: handler } = await import("../api/etrade.js"));
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      if (String(url).includes("/oauth/request_token")) {
        // E*TRADE returns the values percent-encoded
        return { ok: true, status: 200, text: async () => `oauth_token=${encodeURIComponent(AWKWARD)}&oauth_token_secret=s%3D` };
      }
      if (String(url).includes("/rest/v1/col_prefs")) saved = JSON.parse(init.body).cols;
      return { ok: true, status: 201, text: async () => "", json: async () => [] };
    }));
  });
  afterAll(() => vi.unstubAllGlobals());

  it("positive — the page's link carries the encoded token, and it decodes to the issued token", async () => {
    const { status, html } = await run();
    expect(status).toBe(200);
    const href = html.match(/href="(https:\/\/us\.etrade\.com[^"]+)"/)[1];
    expect(new URL(href).searchParams.get("token")).toBe(AWKWARD);
    // the visible link text (what gets copy-pasted to another browser) is the same encoded URL
    expect(html).toContain(`>${href}</a>`);
  });

  it("positive — the token saved for the second step, and the hidden form field, stay UNencoded (the browser encodes the form itself)", async () => {
    const { html } = await run();
    expect(saved.requestToken).toBe(AWKWARD);
    expect(html).toContain(`name="oauth_token" value="${AWKWARD}"`);
  });
});
