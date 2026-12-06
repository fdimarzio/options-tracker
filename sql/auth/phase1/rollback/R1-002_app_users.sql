-- ============================================================================
-- TOD Phase 1 / R1-002: FUNCTIONAL rollback of M002 (app_users). anon STAYS CLOSED.
-- Restores all-column read for signed-in app users (pin/email/auth_user_id readable by them
-- again). RLS policies from M002 stay (read = app users, write = admin only).
-- Use if a client query needs a column that M002 hides and cannot be fixed quickly.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT SELECT ON public.app_users TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
