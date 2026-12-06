-- ============================================================================
-- TOD Phase 1 / R2: BREAK-GLASS full restore to the exact pre-Phase-1 state.
--
-- !! THIS RE-OPENS ANON ACCESS to broker tokens, the PIN/roster and the kill switch for anyone
-- !! holding the public key. Use ONLY with the owner's explicit written approval, time-boxed, and
-- !! only after R1 + a forward fix have failed AND production trading is impaired.
-- !! After any R2: re-attempt the forward fix the same day and rotate Schwab/E*TRADE tokens.
--
-- Do NOT use sql/auth/002_rollback_open_rls.sql instead: it also opens col_prefs_audit and
-- stock_user_settings, which are locked today.
--
-- Restores the exact pre-Phase-1 policies, grants and RLS flags.
-- Safe to run from ANY intermediate state (after M001, M001+M002, M001+M002+M003, or after R1-*).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- col_prefs
DROP POLICY IF EXISTS signed_in_read  ON public.col_prefs;
DROP POLICY IF EXISTS signed_in_write ON public.col_prefs;
DROP POLICY IF EXISTS anon_col_prefs_all ON public.col_prefs;
CREATE POLICY anon_col_prefs_all ON public.col_prefs FOR ALL TO anon USING (true) WITH CHECK (true);
CREATE POLICY signed_in_read  ON public.col_prefs FOR SELECT TO authenticated
  USING ((SELECT public.is_app_user()));
CREATE POLICY signed_in_write ON public.col_prefs FOR ALL TO authenticated
  USING      ((SELECT public.app_role()) IN ('admin','trader'))
  WITH CHECK ((SELECT public.app_role()) IN ('admin','trader'));
GRANT DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON public.col_prefs TO anon, authenticated;

-- app_users
DROP POLICY IF EXISTS app_users_read        ON public.app_users;
DROP POLICY IF EXISTS app_users_admin_write ON public.app_users;
DROP POLICY IF EXISTS "Allow all"           ON public.app_users;
DROP POLICY IF EXISTS anon_all_app_users    ON public.app_users;
CREATE POLICY "Allow all"        ON public.app_users FOR ALL TO public USING (true) WITH CHECK (true);
CREATE POLICY anon_all_app_users ON public.app_users FOR ALL TO anon   USING (true) WITH CHECK (true);
REVOKE ALL ON public.app_users FROM authenticated;
GRANT DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON public.app_users TO anon, authenticated;

-- skynet_controls
DROP POLICY IF EXISTS skynet_read         ON public.skynet_controls;
DROP POLICY IF EXISTS skynet_admin_update ON public.skynet_controls;
ALTER TABLE public.skynet_controls DISABLE ROW LEVEL SECURITY;
GRANT DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON public.skynet_controls TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
