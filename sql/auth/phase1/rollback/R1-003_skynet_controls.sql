-- ============================================================================
-- TOD Phase 1 / R1-003: FUNCTIONAL rollback of M003 (skynet_controls). anon STAYS CLOSED.
-- RLS stays ON; UPDATE is widened from admin-only to admin+trader (the "signed_in_write" shape
-- used by the other control tables). Use if the admin account cannot operate the panel.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS skynet_admin_update ON public.skynet_controls;

CREATE POLICY skynet_admin_update ON public.skynet_controls FOR UPDATE TO authenticated
  USING      ((SELECT public.app_role()) IN ('admin','trader'))
  WITH CHECK ((SELECT public.app_role()) IN ('admin','trader'));

NOTIFY pgrst, 'reload schema';
COMMIT;
