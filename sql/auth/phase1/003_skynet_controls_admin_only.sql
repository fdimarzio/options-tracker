-- ============================================================================
-- TOD Phase 1 / M003: skynet_controls: enable RLS (was OFF), admin-only update
-- Supabase migration name: auth_phase1_003_skynet_controls_admin_only
-- Project: options-tracker (Supabase)
--
-- Effect:
--   * RLS enabled. anon loses ALL access (kill switch, max_order_value, deviation, block_if_loss).
--   * Signed-in app users may read. Only role = 'admin' may UPDATE.
--   * No INSERT/DELETE policy AND no INSERT/DELETE/TRUNCATE privilege for any client role.
--   * Server reads (api/market-refresh.js, api/chase-step.js) use the service key: unaffected.
--   * Behaviour change: a NON-admin toggling the kill switch in the UI becomes a silent no-op
--     (PostgREST returns success with 0 rows). Only the admin account writes today.
-- Rollback: rollback/R1-003_skynet_controls.sql (functional) or rollback/R2_break_glass.sql (full).
-- NOT APPLIED by the PR that adds this file. Apply manually, one file per transaction, in order
-- 001 -> 003, verifying between each, only after the PR is approved.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.skynet_controls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS skynet_read          ON public.skynet_controls;
DROP POLICY IF EXISTS skynet_admin_update  ON public.skynet_controls;

CREATE POLICY skynet_read ON public.skynet_controls FOR SELECT TO authenticated
  USING ((SELECT public.is_app_user()));

CREATE POLICY skynet_admin_update ON public.skynet_controls FOR UPDATE TO authenticated
  USING      ((SELECT public.app_role()) = 'admin')
  WITH CHECK ((SELECT public.app_role()) = 'admin');

REVOKE ALL ON public.skynet_controls FROM anon;
REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.skynet_controls FROM authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
