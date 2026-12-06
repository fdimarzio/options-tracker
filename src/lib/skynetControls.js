// src/lib/skynetControls.js
// The Skynet master switch gates ALL automated order placement, so the screen must never show it
// flipped unless the database really holds the new value.
//
// A plain `update(...).eq("id", id)` is not proof: when row-level security filters the row out,
// PostgREST answers SUCCESS with zero rows changed and no error. `.select()` asks for the changed
// rows back, so "no row came back" is detectable. The caller flips on-screen state only when
// `ok` is true.

import { describeSupabaseError } from "./stocksDataStore.js";

export async function writeMasterSwitch(supabase, id, enabled, now = () => new Date().toISOString()) {
  if (id === null || id === undefined) {
    return { ok: false, reason: "no_id", message: "the Skynet control row has not loaded" };
  }

  let res;
  try {
    res = await supabase
      .from("skynet_controls")
      .update({ master_enabled: enabled, updated_at: now() })
      .eq("id", id)
      .select("id,master_enabled");
  } catch (e) {
    return { ok: false, reason: "exception", message: e?.message || String(e) };
  }

  const { data, error } = res || {};
  if (error) return { ok: false, reason: "error", error, message: describeSupabaseError(error) };

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    return {
      ok: false,
      reason: "no_rows",
      message: "the database changed no rows (you may not have permission, or the control row is missing)",
    };
  }
  if (row.master_enabled !== enabled) {
    return { ok: false, reason: "mismatch", message: `the database holds master_enabled=${row.master_enabled}` };
  }
  return { ok: true, enabled: row.master_enabled };
}
