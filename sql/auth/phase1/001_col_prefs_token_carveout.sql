-- ============================================================================
-- TOD Phase 1 / M001: col_prefs: close anon, carve broker tokens out of every client role
-- Supabase migration name: auth_phase1_001_col_prefs_token_carveout
-- Project: options-tracker (Supabase)
--
-- Effect:
--   * anon loses ALL access to public.col_prefs (policy dropped + privileges revoked).
--   * Signed-in app users keep exactly today's read/write behaviour EXCEPT rows whose id
--     ends in "_tokens" (schwab_tokens, etrade_tokens, any future *_tokens row): those become
--     invisible and unwritable to every client role, admin included. service_role bypasses RLS.
--   * service_col_prefs_all (service_role) is intentionally left in place.
--   * TRUNCATE/REFERENCES/TRIGGER removed from authenticated (TRUNCATE bypasses RLS).
-- Rollback: rollback/R1-001_col_prefs.sql (functional) or rollback/R2_break_glass.sql (full).
-- NOT APPLIED by the PR that adds this file. Apply manually, one file per transaction, in order
-- 001 -> 003, verifying between each, only after the PR is approved.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS anon_col_prefs_all ON public.col_prefs;
DROP POLICY IF EXISTS signed_in_read     ON public.col_prefs;
DROP POLICY IF EXISTS signed_in_write    ON public.col_prefs;

CREATE POLICY signed_in_read ON public.col_prefs FOR SELECT TO authenticated
  USING ((SELECT public.is_app_user()) AND id !~ '_tokens$');

CREATE POLICY signed_in_write ON public.col_prefs FOR ALL TO authenticated
  USING      ((SELECT public.app_role()) IN ('admin','trader') AND id !~ '_tokens$')
  WITH CHECK ((SELECT public.app_role()) IN ('admin','trader') AND id !~ '_tokens$');

REVOKE ALL ON public.col_prefs FROM anon;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.col_prefs FROM authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
