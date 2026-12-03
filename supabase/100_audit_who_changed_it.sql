-- 100: The audit log records WHO made each change
--
-- Until now audit_logs.user_id held the person the record is ABOUT (e.g. the
-- employee whose salary changed), never the person who made the change. Now:
--   user_id        whose record it is (unchanged)
--   actor_id       who made the change (NULL = the system: a scheduled job or
--                  someone running SQL in the Supabase editor)
--   actor_name / actor_role   as they were at the time
--   changed_fields which columns changed (updates only); a save that changes
--                  nothing is no longer logged
-- Face-recognition data is left out of the log.
--
-- Also:
--   * Nobody can write audit entries directly any more (072 let any signed-in
--     user insert rows, i.e. forge entries). The trigger writes them itself.
--   * Now also audited: per diem rates, away plans (approvals, per diem),
--     and changes to attendance records (corrections, reviews, sign-outs).
--
-- Safe to run more than once.

ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS actor_id       uuid,
  ADD COLUMN IF NOT EXISTS actor_name     text,
  ADD COLUMN IF NOT EXISTS actor_role     text,
  ADD COLUMN IF NOT EXISTS changed_fields text[];
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON public.audit_logs (actor_id);

COMMENT ON COLUMN public.audit_logs.user_id  IS 'Whose record it is (the employee the row belongs to)';
COMMENT ON COLUMN public.audit_logs.actor_id IS 'Who made the change; NULL = system (scheduled job or SQL editor)';

CREATE OR REPLACE FUNCTION public.log_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old     jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new     jsonb := CASE WHEN TG_OP IN ('UPDATE', 'INSERT') THEN to_jsonb(NEW) END;
  v_actor   uuid  := auth.uid();
  v_subject uuid;
  v_changed text[];
  v_name    text;
  v_role    text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(n.key ORDER BY n.key) INTO v_changed
    FROM jsonb_each(v_new) n JOIN jsonb_each(v_old) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value AND n.key NOT IN ('updated_at', 'last_office_presence');
    IF v_changed IS NULL THEN RETURN NEW; END IF;          -- nothing really changed
  END IF;

  v_subject := CASE WHEN TG_TABLE_NAME = 'users_profile'
                    THEN coalesce(v_new ->> 'id', v_old ->> 'id')
                    ELSE coalesce(v_new ->> 'user_id', v_old ->> 'user_id') END::uuid;
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'users_profile' THEN v_subject := NULL; END IF;   -- row is gone (FK)

  IF v_actor IS NOT NULL THEN
    SELECT trim(first_name || ' ' || last_name),
           role || CASE WHEN secondary_role IS NOT NULL THEN ' + ' || secondary_role ELSE '' END
      INTO v_name, v_role
    FROM users_profile WHERE id = v_actor;
  END IF;

  INSERT INTO audit_logs (table_name, record_id, action, old_data, new_data, user_id,
                          actor_id, actor_name, actor_role, changed_fields)
  VALUES (TG_TABLE_NAME, coalesce(v_new ->> 'id', v_old ->> 'id')::uuid, TG_OP,
          v_old - 'face_descriptor', v_new - 'face_descriptor',
          CASE WHEN EXISTS (SELECT 1 FROM users_profile WHERE id = v_subject) THEN v_subject END,
          v_actor, coalesce(v_name, CASE WHEN v_actor IS NULL THEN 'System' END),
          coalesce(v_role, CASE WHEN v_actor IS NULL THEN 'system' END), v_changed);
  RETURN coalesce(NEW, OLD);
END;
$$;

-- Only the trigger writes the log
DROP POLICY IF EXISTS audit_insert_trigger ON public.audit_logs;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM authenticated, anon;

-- Audit more of what matters (only where the table exists)
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
      ('per_diem_rates',     'AFTER INSERT OR UPDATE OR DELETE'),
      ('ooo_requests',       'AFTER INSERT OR UPDATE OR DELETE'),
      ('attendance_records', 'AFTER UPDATE OR DELETE')) AS x(tbl, events)
  LOOP
    IF to_regclass('public.' || t.tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS audit_%1$s ON public.%1$I', t.tbl);
      EXECUTE format('CREATE TRIGGER audit_%1$s %2$s ON public.%1$I FOR EACH ROW EXECUTE FUNCTION public.log_audit()', t.tbl, t.events);
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.log_audit() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

-- Check: the latest 10 entries (new ones show who made the change)
SELECT "timestamp" AT TIME ZONE 'Africa/Nairobi' AS at_nairobi, table_name, action, actor_name, actor_role, changed_fields
FROM audit_logs ORDER BY "timestamp" DESC LIMIT 10;
