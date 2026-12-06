// tests/skynet-master-switch.test.js
// The Skynet master switch gates all automated order placement. The UI must flip it on screen ONLY
// when the database really holds the new value. Row-level security can make an UPDATE "succeed"
// with zero rows changed and no error, so an `error`-only check (or no check) shows a kill switch
// as engaged when it is not. These tests pin the helper's verdicts and that every UI write uses it.
// Run: npx vitest run tests/skynet-master-switch.test.js

import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import { writeMasterSwitch } from "../src/lib/skynetControls.js";

// Minimal stand-in for supabase-js's thenable query builder.
function fakeSupabase(result, { throws } = {}) {
  const calls = {};
  const qb = {
    update(payload) { calls.update = payload; return qb; },
    eq(col, val) { calls.eq = [col, val]; return qb; },
    select(cols) { calls.select = cols; return qb; },
    then(resolve, reject) {
      return (throws ? Promise.reject(throws) : Promise.resolve(result)).then(resolve, reject);
    },
  };
  return { calls, client: { from: vi.fn((table) => { calls.table = table; return qb; }) } };
}
const NOW = () => "2026-01-01T00:00:00.000Z";

describe("writeMasterSwitch: verdicts", () => {
  it("positive: row comes back holding the requested value -> ok", async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: 1, master_enabled: true }], error: null });
    const r = await writeMasterSwitch(client, 1, true, NOW);
    expect(r).toEqual({ ok: true, enabled: true });
    expect(calls.table).toBe("skynet_controls");
    expect(calls.update).toEqual({ master_enabled: true, updated_at: "2026-01-01T00:00:00.000Z" });
    expect(calls.eq).toEqual(["id", 1]);
  });

  it("positive: it asks for the changed row back (without .select() zero-row updates are undetectable)", async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: 1, master_enabled: false }], error: null });
    await writeMasterSwitch(client, 1, false, NOW);
    expect(calls.select).toBe("id,master_enabled");
  });

  it("positive: KILLING the switch (false) is recognised as success, not mistaken for 'no value'", async () => {
    const { client } = fakeSupabase({ data: [{ id: 1, master_enabled: false }], error: null });
    expect(await writeMasterSwitch(client, 1, false, NOW)).toEqual({ ok: true, enabled: false });
  });

  it("negative (the H1 case): RLS filtered the row, so success with ZERO rows and no error is NOT ok", async () => {
    const { client } = fakeSupabase({ data: [], error: null });
    const r = await writeMasterSwitch(client, 1, false, NOW);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("no_rows");
    expect(r.message).toMatch(/no rows/);
  });

  it("negative: null data with no error is NOT ok", async () => {
    const { client } = fakeSupabase({ data: null, error: null });
    expect((await writeMasterSwitch(client, 1, true, NOW)).reason).toBe("no_rows");
  });

  it("negative: a PostgREST error is NOT ok and the message carries the code", async () => {
    const { client } = fakeSupabase({ data: null, error: { message: "permission denied for table skynet_controls", code: "42501" } });
    const r = await writeMasterSwitch(client, 1, false, NOW);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("error");
    expect(r.message).toContain("permission denied");
    expect(r.message).toContain("42501");
  });

  it("negative: the row comes back holding a DIFFERENT value than requested -> NOT ok", async () => {
    const { client } = fakeSupabase({ data: [{ id: 1, master_enabled: true }], error: null });
    const r = await writeMasterSwitch(client, 1, false, NOW);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("mismatch");
  });

  it("edge: a thrown network error is caught and reported, never propagated", async () => {
    const { client } = fakeSupabase(null, { throws: new Error("fetch failed") });
    const r = await writeMasterSwitch(client, 1, false, NOW);
    expect(r).toMatchObject({ ok: false, reason: "exception", message: "fetch failed" });
  });

  it("edge: a missing row id never reaches the database", async () => {
    for (const id of [null, undefined]) {
      const { client } = fakeSupabase({ data: [{ id: 1, master_enabled: true }], error: null });
      const r = await writeMasterSwitch(client, id, true, NOW);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe("no_id");
      expect(client.from).not.toHaveBeenCalled();
    }
  });

  it("edge: id 0 is a valid id and IS sent", async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: 0, master_enabled: true }], error: null });
    expect((await writeMasterSwitch(client, 0, true, NOW)).ok).toBe(true);
    expect(calls.eq).toEqual(["id", 0]);
  });

  it("edge: a single-object response (maybeSingle style) is accepted", async () => {
    const { client } = fakeSupabase({ data: { id: 1, master_enabled: true }, error: null });
    expect((await writeMasterSwitch(client, 1, true, NOW)).ok).toBe(true);
  });
});

describe("UI wiring (static): every master-switch write is verified before on-screen state changes", () => {
  const src = fs.readFileSync(path.resolve("src/pri-tod-v3.jsx"), "utf8");

  it("negative: no raw master_enabled update bypasses the helper", () => {
    expect(src).not.toMatch(/from\(\s*["']skynet_controls["']\s*\)\s*\.update\(\s*\{\s*master_enabled/);
  });

  it("positive: the helper is imported and used at both call sites (settings panel and header button)", () => {
    expect(src).toMatch(/import \{ writeMasterSwitch \} from "\.\/lib\/skynetControls\.js";/);
    expect((src.match(/await writeMasterSwitch\(/g) || []).length).toBe(2);
  });

  it("positive: at each call site the result is checked BEFORE local state is flipped", () => {
    const re = /await writeMasterSwitch\(/g;
    let m, seen = 0;
    while ((m = re.exec(src))) {
      seen++;
      const after = src.slice(m.index, m.index + 900);
      const check = after.search(/if \(!result\.ok\)/);
      const flip = after.search(/set(SkynetCtrl|MasterCtrl)\(/);
      expect(check, `call #${seen} has no result.ok check`).toBeGreaterThan(-1);
      expect(flip, `call #${seen} never updates state`).toBeGreaterThan(-1);
      expect(check, `call #${seen} flips state before checking`).toBeLessThan(flip);
      // and the failure branch must return, not fall through to the state update
      expect(after.slice(check, flip), `call #${seen} failure branch does not return`).toMatch(/return;/);
    }
    expect(seen).toBe(2);
  });

  it("positive: the on-screen state is set from what the DATABASE returned, not from what was requested", () => {
    expect(src).toMatch(/setSkynetCtrl\(p=>\(\{\.\.\.p,master_enabled:result\.enabled\}\)\)/);
    expect(src).toMatch(/setMasterCtrl\(p => \(\{ \.\.\.p, master_enabled: result\.enabled \}\)\)/);
  });

  it("positive: the user is told the switch was NOT changed and what state automation is still in", () => {
    const hits = src.match(/NOT SAVED \(Skynet master switch\): \$\{result\.message\}\. The switch was NOT changed/g) || [];
    expect(hits.length).toBe(2);
  });
});

describe("scope guard", () => {
  it("negative: the helper touches only skynet_controls.master_enabled/updated_at (no other control, no auth)", () => {
    const code = fs.readFileSync(path.resolve("src/lib/skynetControls.js"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/auth|rpc|insert|delete|upsert|max_order_value|block_if_loss|max_bid_ask/i);
    expect(code).toContain('.from("skynet_controls")');
  });
});
