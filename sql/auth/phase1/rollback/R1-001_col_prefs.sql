-- ============================================================================
-- TOD Phase 1 / R1-001: FUNCTIONAL rollback of M001 (col_prefs). anon STAYS CLOSED.
-- Restores the pre-Phase-1 signed-in behaviour: signed-in app users can again read/write
-- every col_prefs row INCLUDING *_tokens rows. Use only if a signed-in feature is broken
-- and cannot be forward-fixed quickly. Re-apply M001 as soon as the cause is fixed.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS signed_in_read  ON public.col_prefs;
DROP POLICY IF EXISTS signed_in_write ON public.col_prefs;

CREATE POLICY signed_in_read ON public.col_prefs FOR SELECT TO authenticated
  USING ((SELECT public.is_app_user()));

CREATE POLICY signed_in_write ON public.col_prefs FOR ALL TO authenticated
  USING      ((SELECT public.app_role()) IN ('admin','trader'))
  WITH CHECK ((SELECT public.app_role()) IN ('admin','trader'));

NOTIFY pgrst, 'reload schema';
COMMIT;
