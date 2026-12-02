-- 089: HR steps in when the HOD can't review attendance
--
-- HR could always approve any attendance item, but nothing told them when to.
-- An item now goes to HR when:
--   * the department has no HOD, or the item is the HOD's own attendance,
--   * every HOD of the department is on approved leave today, or
--   * the HOD has not decided within 2 working days of the day in question.
-- HR is notified (at field sign-in if no HOD is available, and in the 08:00
-- morning reminder), and the HOD is told whenever HR decides one of their
-- department's items. HODs on leave no longer get the morning reminder.
--
-- Run after 088. Safe to run more than once.

-- HODs of a user's department who are not on approved leave on p_date
CREATE OR REPLACE FUNCTION public.department_hods_available(p_user_id uuid, p_date date DEFAULT current_date)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT h FROM public.department_hods(p_user_id) h
  WHERE NOT EXISTS (
    SELECT 1 FROM leave_requests l
    WHERE l.user_id = h AND l.status = 'approved' AND p_date BETWEEN l.start_date AND l.end_date);
$$;

-- Active HR admins (for notifications)
CREATE OR REPLACE FUNCTION public.hr_admin_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT id FROM users_profile
  WHERE coalesce(is_active, true) AND (role = 'hr_admin' OR secondary_role = 'hr_admin');
$$;

-- Weekdays after p_from up to and including p_to (0 when p_to <= p_from)
CREATE OR REPLACE FUNCTION public.att_weekdays_between(p_from date, p_to date)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT count(*)::int FROM generate_series(p_from + 1, p_to, interval '1 day') d
  WHERE extract(isodow FROM d) < 6;
$$;

-- Who should decide each waiting item. HR/super admin see every item; an HOD
-- sees their own department's. route = 'hod' or 'hr'.
CREATE OR REPLACE FUNCTION public.attendance_review_routing()
RETURNS TABLE (record_id uuid, route text, route_reason text, hod_names text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH me AS (
    SELECT p.id, p.department_id,
           public.auth_has_role(ARRAY['hr_admin','super_admin']) AS is_hr,
           public.auth_has_role(ARRAY['hod']) AS is_hod
    FROM users_profile p WHERE p.id = auth.uid()
  ), items AS (
    SELECT a.id, a.user_id, a.date,
           (SELECT count(*) FROM public.department_hods(a.user_id)) AS hods,
           (SELECT count(*) FROM public.department_hods_available(a.user_id, current_date)) AS available,
           public.att_weekdays_between(a.date, current_date) AS waited,
           (SELECT string_agg(trim(h.first_name || ' ' || h.last_name), ', ')
              FROM public.department_hods(a.user_id) x JOIN users_profile h ON h.id = x) AS hod_names,
           e.department_id
    FROM attendance_records a JOIN users_profile e ON e.id = a.user_id
    WHERE a.needs_review
  )
  SELECT i.id,
         CASE WHEN i.hods = 0 OR i.available = 0 OR i.waited > 2 THEN 'hr' ELSE 'hod' END,
         CASE
           WHEN i.hods = 0 AND EXISTS (SELECT 1 FROM users_profile u WHERE u.id = i.user_id AND (u.role = 'hod' OR u.secondary_role = 'hod'))
                            THEN 'This is the HOD''s own attendance'
           WHEN i.hods = 0  THEN 'No HOD for this department'
           WHEN i.available = 0 THEN 'HOD on leave'
           WHEN i.waited > 2 THEN 'HOD hasn''t decided in ' || i.waited || ' working days'
           ELSE 'Waiting for the HOD'
         END,
         i.hod_names
  FROM items i, me
  WHERE me.is_hr OR (me.is_hod AND i.department_id = me.department_id);
$$;

-- Field sign-in with no HOD available → tell HR straight away
CREATE OR REPLACE FUNCTION public.att_session_hr_fallback()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_name text;
BEGIN
  IF NEW.mode = 'field' AND NEW.needs_review
     AND NOT EXISTS (SELECT 1 FROM public.department_hods_available(NEW.user_id, NEW.date)) THEN
    SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = NEW.user_id;
    INSERT INTO notifications (user_id, title, message, type, is_read)
    SELECT h, 'Field sign-in to confirm (no HOD available)',
           v_name || ' signed in for field work: ' || coalesce(NEW.place, '—')
             || '. Their HOD is away or there is none, so please confirm it on Attendance Review.', 'attendance', false
    FROM public.hr_admin_ids() h WHERE h <> NEW.user_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS att_session_hr_fallback ON attendance_sessions;
CREATE TRIGGER att_session_hr_fallback AFTER INSERT ON attendance_sessions
  FOR EACH ROW EXECUTE FUNCTION public.att_session_hr_fallback();

-- When someone other than the department's HOD decides, tell the HOD(s)
CREATE OR REPLACE FUNCTION public.att_review_tell_hod()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_name text; v_by text;
BEGIN
  IF NEW.reviewed_by IS NOT NULL AND NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
     AND NEW.review_decision IS NOT NULL
     AND NEW.reviewed_by NOT IN (SELECT public.department_hods(NEW.user_id)) THEN
    SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = NEW.user_id;
    SELECT trim(first_name || ' ' || last_name) INTO v_by FROM users_profile WHERE id = NEW.reviewed_by;
    INSERT INTO notifications (user_id, title, message, type, is_read)
    SELECT h, 'Attendance decided by HR',
           coalesce(v_by, 'HR') || ' ' || NEW.review_decision || ' ' || v_name || '''s attendance for '
             || to_char(NEW.date, 'Dy DD Mon') || ' on your behalf.', 'attendance', false
    FROM public.department_hods(NEW.user_id) h WHERE h <> NEW.reviewed_by;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS att_review_tell_hod ON attendance_records;
CREATE TRIGGER att_review_tell_hod AFTER UPDATE OF reviewed_at ON attendance_records
  FOR EACH ROW EXECUTE FUNCTION public.att_review_tell_hod();

-- Morning reminder (replaces 088's): available HODs get their department's
-- items that are still theirs; HR gets a count of items that need HR.
CREATE OR REPLACE FUNCTION public.remind_pending_attendance_reviews()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer; m integer;
BEGIN
  WITH items AS (
    SELECT a.id, a.user_id,
           (SELECT count(*) FROM public.department_hods(a.user_id)) AS hods,
           (SELECT count(*) FROM public.department_hods_available(a.user_id, current_date)) AS available,
           public.att_weekdays_between(a.date, current_date) AS waited
    FROM attendance_records a WHERE a.needs_review
  )
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT h.hod, 'Attendance to review',
         h.items || ' attendance item' || CASE WHEN h.items > 1 THEN 's' ELSE '' END
           || ' in your department ' || CASE WHEN h.items > 1 THEN 'are' ELSE 'is' END
           || ' waiting for you on Attendance Review. After 2 working days they pass to HR.', 'attendance', false
  FROM (
    SELECT hod, count(*) AS items
    FROM items i CROSS JOIN LATERAL public.department_hods_available(i.user_id, current_date) hod
    WHERE i.waited <= 2 GROUP BY hod
  ) h;
  GET DIAGNOSTICS n = ROW_COUNT;

  WITH items AS (
    SELECT a.user_id,
           (SELECT count(*) FROM public.department_hods_available(a.user_id, current_date)) AS available,
           public.att_weekdays_between(a.date, current_date) AS waited
    FROM attendance_records a WHERE a.needs_review
  ), hr_items AS (
    SELECT count(*) AS c FROM items WHERE available = 0 OR waited > 2
  )
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT h, 'Attendance needs HR',
         c || ' attendance item' || CASE WHEN c > 1 THEN 's' ELSE '' END
           || ' could not be reviewed by an HOD (away, none, or not decided in 2 working days). '
           || 'Open Attendance Review → Needs HR.', 'attendance', false
  FROM hr_items, public.hr_admin_ids() h WHERE c > 0;
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN n + m;
END;
$$;

REVOKE ALL ON FUNCTION public.department_hods_available(uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hr_admin_ids() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.att_session_hr_fallback() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.att_review_tell_hod() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remind_pending_attendance_reviews() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attendance_review_routing() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_review_routing() TO authenticated;

NOTIFY pgrst, 'reload schema';

-- Check: what's waiting and who should decide it (empty in the SQL editor is
-- normal, since auth.uid() is not set there)
SELECT a.date, trim(e.first_name || ' ' || e.last_name) AS employee,
       (SELECT count(*) FROM public.department_hods_available(a.user_id)) AS hods_available,
       public.att_weekdays_between(a.date, current_date) AS working_days_waiting
FROM attendance_records a JOIN users_profile e ON e.id = a.user_id
WHERE a.needs_review ORDER BY a.date;
