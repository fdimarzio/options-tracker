-- ============================================================================
-- TOD Phase 1 / M002: app_users: close anon, hide PIN/email/auth binding, admin-only writes
-- Supabase migration name: auth_phase1_002_app_users_lockdown
-- Project: options-tracker (Supabase)
--
-- Effect:
--   * "Allow all" (TO public: anon AND authenticated) and anon_all_app_users are dropped.
--   * Signed-in app users may read only: id, name, initials, color, role (column-level grant).
--     pin, email, auth_user_id, created_at are unreadable by anon and authenticated.
--     (`select *` from a client now fails with 42501. By design.)
--   * Only role = 'admin' may insert/update/delete (RLS); anon has no privileges at all.
--   * claim_app_user(), is_app_user(), app_role() are SECURITY DEFINER owned by postgres: unaffected.
--   * The pin column is NOT dropped here (Phase 1b, after soak).
-- Rollback: rollback/R1-002_app_users.sql (functional) or rollback/R2_break_glass.sql (full).
-- NOT APPLIED by the PR that adds this file. Apply manually, one file per transaction, in order
-- 001 -> 003, verifying between each, only after the PR is approved.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS "Allow all"            ON public.app_users;
DROP POLICY IF EXISTS anon_all_app_users     ON public.app_users;
DROP POLICY IF EXISTS app_users_read         ON public.app_users;
DROP POLICY IF EXISTS app_users_admin_write  ON public.app_users;

CREATE POLICY app_users_read ON public.app_users FOR SELECT TO authenticated
  USING ((SELECT public.is_app_user()));

CREATE POLICY app_users_admin_write ON public.app_users FOR ALL TO authenticated
  USING      ((SELECT public.app_role()) = 'admin')
  WITH CHECK ((SELECT public.app_role()) = 'admin');

REVOKE ALL ON public.app_users FROM anon;
REVOKE ALL ON public.app_users FROM authenticated;
GRANT SELECT (id, name, initials, color, role) ON public.app_users TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.app_users TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
