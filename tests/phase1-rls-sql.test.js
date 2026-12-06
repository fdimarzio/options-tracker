// tests/phase1-rls-sql.test.js
// STRUCTURAL guards over sql/auth/phase1/ (access lockdown for col_prefs, app_users, skynet_controls).
// These are TEXT checks of the delivered SQL and of the client code that must keep working against it.
// They do not execute SQL and are not a substitute for the rolled-back rehearsal or the post-apply
// verification queries; they pin the safety properties that can be checked statically so a later edit
// cannot silently weaken them. NOTHING in this PR applies the SQL to any database.
// Run: npx vitest run tests/phase1-rls-sql.test.js

import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const DIR = path.resolve("sql/auth/phase1");
const MIGRATIONS = [
  "001_col_prefs_token_carveout.sql",
  "002_app_users_lockdown.sql",
  "003_skynet_controls_admin_only.sql",
];
const R1 = ["R1-001_col_prefs.sql", "R1-002_app_users.sql", "R1-003_skynet_controls.sql"];
const R2 = "R2_break_glass.sql";
const PHASE1_TABLES = ["col_prefs", "app_users", "skynet_controls"];

const readRaw = (rel) => fs.readFileSync(path.join(DIR, rel), "utf8");
const stripComments = (s) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
const code = (rel) => stripComments(readRaw(rel));
const flat = (rel) => code(rel).replace(/\s+/g, " ").trim();

const policiesCreated = (sql) =>
  [...sql.matchAll(/CREATE POLICY\s+("[^"]+"|\w+)\s+ON\s+public\.(\w+)\s+FOR\s+(\w+)\s+TO\s+(\w+)/gi)].map((m) => ({
    name: m[1].replace(/"/g, ""), table: m[2], cmd: m[3].toUpperCase(), role: m[4].toLowerCase(),
  }));
const policiesDropped = (sql) =>
  [...sql.matchAll(/DROP POLICY IF EXISTS\s+("[^"]+"|\w+)\s+ON\s+public\.(\w+)/gi)].map((m) => ({
    name: m[1].replace(/"/g, ""), table: m[2],
  }));

describe("layout", () => {
  it("positive — exactly the expected files exist, nothing else", () => {
    expect(fs.readdirSync(DIR).sort()).toEqual([...MIGRATIONS, "rollback"].sort());
    expect(fs.readdirSync(path.join(DIR, "rollback")).sort()).toEqual([...R1, R2].sort());
  });

  it("positive — migrations are numbered in apply order", () => {
    expect(MIGRATIONS.map((f) => f.slice(0, 3))).toEqual(["001", "002", "003"]);
  });

  it("positive — every file is a single transaction with a lock_timeout and a PostgREST reload", () => {
    for (const rel of [...MIGRATIONS, ...R1.map((f) => `rollback/${f}`), `rollback/${R2}`]) {
      const c = code(rel).trim();
      expect(c, rel).toMatch(/^BEGIN;/);
      expect(c, rel).toMatch(/COMMIT;$/);
      expect((c.match(/\bBEGIN;/g) || []).length, rel).toBe(1);
      expect((c.match(/\bCOMMIT;/g) || []).length, rel).toBe(1);
      expect(c, rel).toMatch(/SET LOCAL lock_timeout = '5s';/);
      expect(c, rel).toContain("NOTIFY pgrst, 'reload schema';");
    }
  });

  it("positive — migrations are labelled as not applied by the PR that adds them", () => {
    for (const f of MIGRATIONS) expect(readRaw(f), f).toMatch(/NOT APPLIED by the PR/);
  });
});

describe("forward migrations are strictly additive hardening", () => {
  for (const f of MIGRATIONS) {
    const sql = code(f);

    it(`negative — ${f} never creates an anon/public policy, grants to anon/public, or uses USING (true)`, () => {
      expect(policiesCreated(sql).filter((p) => p.role === "anon" || p.role === "public")).toEqual([]);
      expect(sql).not.toMatch(/GRANT[^;]*\bTO\b[^;]*\b(anon|public)\b/i);
      expect(sql).not.toMatch(/USING\s*\(\s*true\s*\)/i);
      expect(sql).not.toMatch(/WITH CHECK\s*\(\s*true\s*\)/i);
    });

    it(`negative — ${f} does not disable RLS, destroy data, change the schema or touch functions`, () => {
      expect(sql).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
      expect(sql).not.toMatch(/\b(DROP TABLE|TRUNCATE\s+(TABLE\s+)?public|DELETE FROM|INSERT INTO|UPDATE\s+public\.\w+\s+SET|DROP COLUMN|ALTER COLUMN|ADD COLUMN)\b/i);
      expect(sql).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(OR REPLACE\s+)?FUNCTION\b/i);
      expect(sql).not.toMatch(/\bFORCE ROW LEVEL SECURITY\b/i);
    });

    it(`positive — ${f} revokes everything from anon on its table`, () => {
      expect(sql).toMatch(/REVOKE ALL ON public\.\w+ FROM anon;/);
    });

    it(`positive — ${f} is idempotent: every CREATE POLICY is preceded by DROP POLICY IF EXISTS of the same name`, () => {
      const created = policiesCreated(sql);
      expect(created.length).toBeGreaterThan(0);
      for (const p of created) {
        const dropAt = sql.search(new RegExp(`DROP POLICY IF EXISTS\\s+"?${p.name}"?\\s+ON\\s+public\\.${p.table}\\b`));
        const createAt = sql.search(new RegExp(`CREATE POLICY\\s+"?${p.name}"?\\s+ON\\s+public\\.${p.table}\\b`));
        expect(dropAt, `${f}: no DROP for ${p.name}`).toBeGreaterThan(-1);
        expect(dropAt, `${f}: ${p.name} dropped after created`).toBeLessThan(createAt);
      }
    });
  }

  it("positive — together they touch only the three Phase 1 tables", () => {
    for (const f of MIGRATIONS) {
      const tables = new Set([...code(f).matchAll(/\bpublic\.(\w+)/g)].map((m) => m[1]));
      for (const t of tables) {
        if (["is_app_user", "app_role"].includes(t)) continue; // helper functions referenced inside policies
        expect(PHASE1_TABLES, `${f} touches ${t}`).toContain(t);
      }
    }
  });
});

describe("001 col_prefs: token rows are unreachable by every client role", () => {
  const sql = flat("001_col_prefs_token_carveout.sql");

  it("positive — both authenticated policies exclude ids ending in _tokens (USING and WITH CHECK)", () => {
    expect(sql).toMatch(/CREATE POLICY signed_in_read ON public\.col_prefs FOR SELECT TO authenticated USING \(\(SELECT public\.is_app_user\(\)\) AND id !~ '_tokens\$'\)/);
    expect(sql).toMatch(/CREATE POLICY signed_in_write ON public\.col_prefs FOR ALL TO authenticated USING \(\(SELECT public\.app_role\(\)\) IN \('admin','trader'\) AND id !~ '_tokens\$'\) WITH CHECK \(\(SELECT public\.app_role\(\)\) IN \('admin','trader'\) AND id !~ '_tokens\$'\)/);
  });

  it("positive — drops the anon policy and removes TRUNCATE (which bypasses RLS) from authenticated", () => {
    expect(sql).toContain("DROP POLICY IF EXISTS anon_col_prefs_all ON public.col_prefs;");
    expect(sql).toContain("REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.col_prefs FROM authenticated;");
  });

  it("negative — the service_role policy is left in place (the server reads and writes the token rows)", () => {
    expect(sql).not.toMatch(/DROP POLICY[^;]*service_col_prefs_all/);
    expect(sql).not.toMatch(/REVOKE[^;]*\bservice_role\b/);
  });

  it("negative — no policy of its own mentions service_role or grants anything", () => {
    expect(sql).not.toMatch(/\bGRANT\b/);
  });
});

describe("002 app_users: roster-only column grant, admin-only writes", () => {
  const sql = flat("002_app_users_lockdown.sql");
  const GRANTED = ["id", "name", "initials", "color", "role"];

  it("positive — authenticated may SELECT only the roster columns", () => {
    const m = sql.match(/GRANT SELECT \(([^)]*)\) ON public\.app_users TO authenticated;/);
    expect(m).toBeTruthy();
    expect(m[1].split(",").map((s) => s.trim())).toEqual(GRANTED);
  });

  it("negative — pin, email, auth_user_id and created_at are never granted to any client role", () => {
    for (const secret of ["pin", "email", "auth_user_id", "created_at"]) {
      expect(sql, secret).not.toMatch(new RegExp(`GRANT[^;]*\\b${secret}\\b`, "i"));
    }
    expect(sql).not.toMatch(/GRANT SELECT ON public\.app_users/i); // table-wide SELECT would expose them
    expect(sql).not.toMatch(/GRANT ALL/i);
  });

  it("positive — the table-level privileges are cleared before the column grant", () => {
    const revokeAuth = sql.indexOf("REVOKE ALL ON public.app_users FROM authenticated;");
    const grantCols = sql.indexOf("GRANT SELECT (");
    expect(revokeAuth).toBeGreaterThan(-1);
    expect(grantCols).toBeGreaterThan(revokeAuth);
  });

  it("positive — all writes are admin-only in both USING and WITH CHECK, reads need an allow-listed user", () => {
    expect(sql).toMatch(/CREATE POLICY app_users_admin_write ON public\.app_users FOR ALL TO authenticated USING \(\(SELECT public\.app_role\(\)\) = 'admin'\) WITH CHECK \(\(SELECT public\.app_role\(\)\) = 'admin'\)/);
    expect(sql).toMatch(/CREATE POLICY app_users_read ON public\.app_users FOR SELECT TO authenticated USING \(\(SELECT public\.is_app_user\(\)\)\)/);
  });

  it("positive — drops BOTH legacy open policies (the TO public one applies to authenticated too)", () => {
    expect(sql).toContain('DROP POLICY IF EXISTS "Allow all" ON public.app_users;');
    expect(sql).toContain("DROP POLICY IF EXISTS anon_all_app_users ON public.app_users;");
  });

  it("negative — the pin column is NOT dropped here (that is a separate, irreversible follow-up)", () => {
    expect(sql).not.toMatch(/pin/i);
  });
});

describe("003 skynet_controls: RLS on, read for app users, UPDATE for admin only", () => {
  const sql = flat("003_skynet_controls_admin_only.sql");

  it("positive — enables RLS and creates exactly one SELECT and one UPDATE policy", () => {
    expect(sql).toContain("ALTER TABLE public.skynet_controls ENABLE ROW LEVEL SECURITY;");
    const policies = policiesCreated(sql);
    expect(policies.map((p) => `${p.cmd}:${p.role}`).sort()).toEqual(["SELECT:authenticated", "UPDATE:authenticated"]);
  });

  it("positive — UPDATE is admin-only in USING and WITH CHECK", () => {
    expect(sql).toMatch(/CREATE POLICY skynet_admin_update ON public\.skynet_controls FOR UPDATE TO authenticated USING \(\(SELECT public\.app_role\(\)\) = 'admin'\) WITH CHECK \(\(SELECT public\.app_role\(\)\) = 'admin'\)/);
  });

  it("negative — no INSERT/DELETE/ALL policy, and INSERT/DELETE/TRUNCATE are revoked from authenticated", () => {
    expect(policiesCreated(sql).filter((p) => ["INSERT", "DELETE", "ALL"].includes(p.cmd))).toEqual([]);
    expect(sql).toContain("REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.skynet_controls FROM authenticated;");
  });
});

describe("rollbacks", () => {
  it("negative — R1 (functional) files never re-open anon", () => {
    for (const f of R1) {
      const sql = code(`rollback/${f}`);
      expect(policiesCreated(sql).filter((p) => p.role === "anon" || p.role === "public"), f).toEqual([]);
      expect(sql, f).not.toMatch(/GRANT[^;]*\banon\b/i);
      expect(sql, f).not.toMatch(/USING\s*\(\s*true\s*\)/i);
      expect(sql, f).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
    }
    for (const f of R1) expect(readRaw(`rollback/${f}`), f).toMatch(/anon STAYS CLOSED/);
  });

  it("positive — R1-001 restores the plain signed-in policies (no token carve-out)", () => {
    const sql = flat("rollback/R1-001_col_prefs.sql");
    expect(sql).toMatch(/CREATE POLICY signed_in_read ON public\.col_prefs FOR SELECT TO authenticated USING \(\(SELECT public\.is_app_user\(\)\)\)/);
    expect(sql).not.toContain("_tokens");
  });

  it("positive — R1-002 only restores the column read; the admin-only write policy stays", () => {
    const sql = flat("rollback/R1-002_app_users.sql");
    expect(sql).toContain("GRANT SELECT ON public.app_users TO authenticated;");
    expect(policiesCreated(sql)).toEqual([]);
  });

  it("positive — R1-003 widens UPDATE to admin+trader but keeps RLS on", () => {
    const sql = flat("rollback/R1-003_skynet_controls.sql");
    expect(sql).toMatch(/USING \(\(SELECT public\.app_role\(\)\) IN \('admin','trader'\)\)/);
    expect(sql).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
  });

  it("positive — R2 is the ONLY file that re-opens anon, and says so loudly", () => {
    const raw = readRaw(`rollback/${R2}`);
    expect(raw).toMatch(/BREAK-GLASS/);
    expect(raw).toMatch(/RE-OPENS ANON ACCESS/);
    expect(raw).toMatch(/Do NOT use sql\/auth\/002_rollback_open_rls\.sql/);
    const anon = policiesCreated(code(`rollback/${R2}`)).filter((p) => p.role === "anon");
    expect(anon.map((p) => `${p.table}.${p.name}`).sort()).toEqual(["app_users.anon_all_app_users", "col_prefs.anon_col_prefs_all"]);
  });

  it("positive — R2 undoes every policy and the RLS change a forward migration introduced", () => {
    const r2 = code(`rollback/${R2}`);
    const r2Created = new Set(policiesCreated(r2).map((p) => `${p.table}.${p.name}`));
    const r2Dropped = new Set(policiesDropped(r2).map((d) => `${d.table}.${d.name}`));
    for (const f of MIGRATIONS) {
      for (const p of policiesCreated(code(f))) {
        const key = `${p.table}.${p.name}`;
        // either dropped (and not re-created as the new shape) or re-created in its OLD shape
        expect(r2Dropped.has(key) || r2Created.has(key), `${f}: ${key}`).toBe(true);
      }
    }
    expect(r2).toContain("ALTER TABLE public.skynet_controls DISABLE ROW LEVEL SECURITY;");
  });

  it("positive — R2 restores explicit privileges (never GRANT ALL, which would also add MAINTAIN on newer Postgres)", () => {
    const sql = flat(`rollback/${R2}`);
    expect(sql).not.toMatch(/GRANT ALL/i);
    for (const t of PHASE1_TABLES) {
      expect(sql).toContain(`GRANT DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON public.${t} TO anon, authenticated;`);
    }
  });

  it("positive — R2 does not touch the token carve-out's table-level service policy or any other table", () => {
    const sql = code(`rollback/${R2}`);
    expect(sql).not.toMatch(/service_col_prefs_all/);
    for (const t of new Set([...sql.matchAll(/\bpublic\.(\w+)/g)].map((m) => m[1]))) {
      if (["is_app_user", "app_role"].includes(t)) continue;
      expect(PHASE1_TABLES).toContain(t);
    }
  });
});

// The SQL above is only safe to apply if the deployed client already works against it.
// These read the real client and server source on this branch.
describe("client / server code is compatible with the locked-down tables", () => {
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p) : /\.(jsx?|mjs|cjs)$/.test(e.name) ? [p] : [];
    });
  const clientFiles = walk(path.resolve("src")).map((p) => [p, fs.readFileSync(p, "utf8")]);

  it("positive — every browser read of app_users selects only columns the grant allows (never `*`)", () => {
    const allowed = new Set(["id", "name", "initials", "color", "role"]);
    let seen = 0;
    for (const [file, text] of clientFiles) {
      for (const m of text.matchAll(/from\(\s*["']app_users["']\s*\)\s*\.select\(\s*["']([^"']*)["']/g)) {
        seen++;
        expect(m[1], `${file}: select("${m[1]}")`).not.toMatch(/\*/);
        for (const col of m[1].split(",").map((s) => s.trim())) expect(allowed, `${file}: ${col}`).toContain(col);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it("negative — the browser never filters or orders on a hidden app_users column", () => {
    for (const [file, text] of clientFiles) {
      for (const m of text.matchAll(/from\(\s*["']app_users["']\s*\)([^;\n]*)/g)) {
        expect(m[1], file).not.toMatch(/\.(eq|neq|in|order|filter|match|like|ilike)\(\s*["'](pin|email|auth_user_id|created_at)["']/);
      }
    }
  });

  it("negative — the browser never touches broker token rows (they are unreachable by clients after 001)", () => {
    for (const [file, text] of clientFiles) {
      expect(text, file).not.toMatch(/schwab_tokens|etrade_tokens/);
    }
  });

  it("positive — the browser only UPDATEs skynet_controls (no insert/upsert/delete policy exists after 003)", () => {
    for (const [file, text] of clientFiles) {
      expect(text, file).not.toMatch(/from\(\s*["']skynet_controls["']\s*\)\s*\.(insert|upsert|delete)\(/);
    }
  });

  it("positive — the server resolves the allow-listed user with the service key when present (the lookup filters on a column clients cannot read)", () => {
    const auth = fs.readFileSync(path.resolve("api/_lib/auth.js"), "utf8");
    expect(auth).toMatch(/env\.SUPABASE_SERVICE_KEY/);
    expect(auth).toMatch(/key \|\| anon/);
    expect(auth).toMatch(/app_users\?auth_user_id=eq\./);
  });
});
