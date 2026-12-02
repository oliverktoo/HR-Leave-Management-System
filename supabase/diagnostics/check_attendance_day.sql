-- READ-ONLY: what is stored for one person's recent attendance, and whether
-- the old sign-in route is still open. Changes nothing.
-- 1. Put the person's work email on the line marked ◄ below.
-- 2. Run in the Supabase SQL editor and paste the single JSON cell back.
WITH who AS (
  SELECT id, employee_id, first_name || ' ' || last_name AS name
  FROM users_profile
  WHERE lower(email) = lower('PUT.EMAIL@footballkenya.org')        -- ◄ the person's email
)
SELECT json_build_object(
  'person', (SELECT row_to_json(w) FROM who w),
  'day_records_last_7_days', (
    SELECT json_agg(json_build_object(
      'date', r.date, 'check_in', r.check_in_time, 'check_out', r.check_out_time,
      'hours', r.work_hours, 'status', r.status, 'location', r.location,
      'selfie', r.selfie_url IS NOT NULL, 'needs_review', r.needs_review,
      'created', r.created_at, 'updated', r.updated_at) ORDER BY r.date DESC)
    FROM attendance_records r JOIN who ON who.id = r.user_id
    WHERE r.date >= current_date - 7),
  'sessions_last_7_days', (
    SELECT json_agg(json_build_object(
      'date', s.date, 'mode', s.mode, 'place', s.place, 'start', s.started_at, 'end', s.ended_at,
      'distance_m', s.distance_m, 'selfie', s.selfie_url IS NOT NULL, 'needs_review', s.needs_review) ORDER BY s.started_at)
    FROM attendance_sessions s JOIN who ON who.id = s.user_id
    WHERE s.date >= current_date - 7),
  'old_signin_route_still_open', (
    SELECT json_agg(json_build_object('function', p.oid::regprocedure::text,
                                      'staff_can_call', has_function_privilege('authenticated', p.oid, 'EXECUTE')))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('server_clock_in', 'server_clock_out')),
  'migrations_applied', json_build_object(
    '087_sign_in_function', to_regprocedure('public.attendance_sign_out(numeric,numeric,numeric,text)') IS NOT NULL,
    '088_sessions_table', to_regclass('public.attendance_sessions') IS NOT NULL,
    '094_self_edit_block', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'attendance_no_self_edit'),
    'office_check_on_setting', (SELECT to_jsonb(s) ->> 'enforce_geofence' FROM system_settings s ORDER BY s.id LIMIT 1))
) AS attendance_check;
