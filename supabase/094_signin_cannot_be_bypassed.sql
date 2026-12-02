-- 094: Sign-in can't be bypassed
--
-- Reported: signing in again replaced the earlier session, an Office sign-in
-- was accepted away from the office, and the selfie could be skipped.
--
--  1. Office sign-in now ALWAYS requires being at an office (within its
--     radius). Before, this depended on system_settings.enforce_geofence,
--     which is off by default. Away from the office, choose Field (HOD
--     confirms) or Remote (needs permission). A sign-in made offline on the
--     phone is still accepted and reviewed.
--  2. Nobody can write their OWN attendance record directly — not even HR or
--     admins (087 left HR a direct write route for corrections, which old
--     copies of the app use to overwrite the day, skip the selfie and skip the
--     location check). Signing in/out goes through attendance_sign_in /
--     attendance_sign_out only. HR can still correct OTHER people's records.
--
-- Old copies of the app (the phone app built in April 2026, or a browser
-- holding an old version) now get an error instead: rebuild/reinstall the
-- phone app and refresh browsers.
--
-- Run after 093. Safe to run more than once.

-- ─── 1. Direct writes to your own attendance ────────────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_no_self_edit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Server functions (SECURITY DEFINER) run as their owner and are not affected
  IF current_user IN ('authenticated', 'anon')
     AND (CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END = auth.uid()
          OR (TG_OP = 'UPDATE' AND OLD.user_id = auth.uid())) THEN
    RAISE EXCEPTION 'Sign in and out with the Sign In button. If this keeps happening, refresh the page or update the app.'
      USING ERRCODE = '42501';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS attendance_no_self_edit ON public.attendance_records;
CREATE TRIGGER attendance_no_self_edit BEFORE INSERT OR UPDATE OR DELETE ON public.attendance_records
  FOR EACH ROW EXECUTE FUNCTION public.attendance_no_self_edit();

DO $$
BEGIN
  IF to_regclass('public.attendance_sessions') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS attendance_no_self_edit ON public.attendance_sessions';
    EXECUTE 'CREATE TRIGGER attendance_no_self_edit BEFORE INSERT OR UPDATE OR DELETE ON public.attendance_sessions
             FOR EACH ROW EXECUTE FUNCTION public.attendance_no_self_edit()';
  END IF;
END $$;

-- ─── 2. Office sign-in always checks the location (replaces 090's) ─────────
CREATE OR REPLACE FUNCTION public.attendance_sign_in(
  p_mode                text    DEFAULT 'office',
  p_lat                 numeric DEFAULT NULL,
  p_lng                 numeric DEFAULT NULL,
  p_accuracy            numeric DEFAULT NULL,
  p_selfie_url          text    DEFAULT NULL,
  p_face_match_score    float   DEFAULT NULL,
  p_face_verified_auto  boolean DEFAULT NULL,
  p_notes               text    DEFAULT NULL,
  p_place               text    DEFAULT NULL,
  p_offline_captured_at timestamptz DEFAULT NULL
)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_mode    text := lower(coalesce(p_mode, 'office'));
  v_prof    record;
  v_time    timestamptz := now();
  v_offline boolean := p_offline_captured_at IS NOT NULL;
  v_date    date;
  v_local   time;
  v_office  record;
  v_start   time;
  v_grace   integer;
  v_dayoff  boolean := false;
  v_status  text := 'present';
  v_day     attendance_records%ROWTYPE;
  v_reasons text[] := '{}';
  v_place   text := nullif(trim(p_place), '');
  v_plan    ooo_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF v_mode NOT IN ('office','field','remote') THEN RAISE EXCEPTION 'Choose Office, Field or Remote'; END IF;
  SELECT employee_id, first_name, last_name, is_active, remote_work_allowed INTO v_prof FROM users_profile WHERE id = v_uid;
  IF NOT FOUND OR NOT coalesce(v_prof.is_active, true) THEN RAISE EXCEPTION 'Your staff profile is not active'; END IF;

  IF v_offline THEN
    IF p_offline_captured_at > now() + interval '5 minutes' OR p_offline_captured_at < now() - interval '24 hours' THEN
      RAISE EXCEPTION 'Offline sign-ins must be sent within 24 hours';
    END IF;
    v_time := least(p_offline_captured_at, now());
    v_reasons := v_reasons || 'Signed in offline — time taken from the phone';
  ELSIF coalesce(trim(p_selfie_url), '') = '' THEN
    RAISE EXCEPTION 'A selfie is required to sign in';
  END IF;

  IF EXISTS (SELECT 1 FROM attendance_sessions WHERE user_id = v_uid AND ended_at IS NULL) THEN
    RAISE EXCEPTION 'You are already signed in. Sign out of your current session first.';
  END IF;

  v_date  := (v_time AT TIME ZONE 'Africa/Nairobi')::date;
  v_local := (v_time AT TIME ZONE 'Africa/Nairobi')::time;
  SELECT * INTO v_office FROM public.nearest_office(p_lat, p_lng, p_accuracy);
  -- 090: an approved away plan covering today
  SELECT * INTO v_plan FROM ooo_requests
  WHERE user_id = v_uid AND status = 'hr_approved' AND v_date BETWEEN start_date AND end_date
  ORDER BY start_date LIMIT 1;

  IF v_mode = 'office' THEN
    IF NOT v_offline THEN   -- 094: always, whatever the enforce_geofence setting
      IF p_lat IS NULL OR p_lng IS NULL THEN
        RAISE EXCEPTION 'Your location is needed to sign in. Allow location access and try again.';
      END IF;
      IF v_office.office_id IS NULL THEN RAISE EXCEPTION 'No office location is set up. Contact HR.'; END IF;
      IF v_office.distance_m > v_office.allowed_m THEN
        RAISE EXCEPTION 'You are % m from % — sign in at the office (within % m), or choose Field if you are working elsewhere.',
          v_office.distance_m, v_office.office_name, v_office.allowed_m;
      END IF;
    END IF;
  ELSIF v_mode = 'field' THEN
    IF p_lat IS NULL OR p_lng IS NULL THEN RAISE EXCEPTION 'Your location is needed for a field sign-in'; END IF;
    IF v_plan.id IS NOT NULL AND v_place IS NULL THEN v_place := v_plan.destination; END IF;
    IF length(coalesce(v_place, '')) < 3 THEN RAISE EXCEPTION 'Say where you are and what for (e.g. "Nyayo, U-17 match")'; END IF;
    IF v_plan.id IS NULL THEN   -- on an approved away plan: already confirmed
      v_reasons := v_reasons || ('Field: ' || v_place || ' — confirm');
    END IF;
  ELSE  -- remote
    IF NOT coalesce(v_prof.remote_work_allowed, false) THEN
      RAISE EXCEPTION 'Remote work needs a standing permission from your HOD';
    END IF;
  END IF;

  -- The day record (one per day), created by the first session
  SELECT * INTO v_day FROM attendance_records WHERE user_id = v_uid AND date = v_date FOR UPDATE;
  IF NOT FOUND THEN
    SELECT ws.start_time, ws.grace_period_minutes, r.is_day_off INTO v_start, v_grace, v_dayoff
    FROM staff_rota r LEFT JOIN work_schedules ws ON ws.id = r.schedule_id
    WHERE r.user_id = v_uid AND r.rota_date = v_date;
    IF v_start IS NULL THEN
      SELECT s.work_start_time, s.late_threshold_minutes INTO v_start, v_grace
      FROM attendance_settings s ORDER BY s.updated_at DESC NULLS LAST LIMIT 1;
    END IF;
    IF NOT coalesce(v_dayoff, false) AND v_start IS NOT NULL AND v_plan.id IS NULL
       AND v_local > v_start + make_interval(mins => coalesce(v_grace, 0)) THEN
      v_status := 'late';
    END IF;

    INSERT INTO attendance_records (
      user_id, employee_id, employee_name, check_in_time, date, status, location, notes,
      selfie_url, face_match_score, face_verified_auto,
      check_in_lat, check_in_lng, check_in_accuracy, check_in_office_id, check_in_distance_m, is_offline_sync
    ) VALUES (
      v_uid, v_prof.employee_id, trim(v_prof.first_name || ' ' || v_prof.last_name), v_time, v_date, v_status,
      CASE v_mode WHEN 'field' THEN 'Field: ' || v_place
                  WHEN 'remote' THEN 'Remote'
                  ELSE CASE WHEN v_office.office_id IS NOT NULL THEN v_office.office_name || ' (' || v_office.distance_m || ' m)' END END,
      nullif(trim(p_notes), ''),
      nullif(trim(p_selfie_url), ''), p_face_match_score, p_face_verified_auto,
      p_lat, p_lng, p_accuracy, v_office.office_id, v_office.distance_m, v_offline
    ) RETURNING * INTO v_day;
  ELSIF v_day.check_out_time IS NULL AND NOT EXISTS (SELECT 1 FROM attendance_sessions WHERE record_id = v_day.id) THEN
    RAISE EXCEPTION 'You are already signed in today. Sign out first.';   -- a day started before sessions existed
  END IF;

  INSERT INTO attendance_sessions (
    record_id, user_id, date, mode, place, started_at, start_lat, start_lng, start_accuracy, office_id, distance_m,
    selfie_url, face_match_score, face_verified_auto, is_offline, needs_review, review_reason, notes
  ) VALUES (
    v_day.id, v_uid, v_date, v_mode, v_place, v_time, p_lat, p_lng, p_accuracy, v_office.office_id, v_office.distance_m,
    nullif(trim(p_selfie_url), ''), p_face_match_score, p_face_verified_auto, v_offline,
    cardinality(v_reasons) > 0, nullif(array_to_string(v_reasons, '; '), ''), nullif(trim(p_notes), '')
  );

  PERFORM public.att_refresh_day(v_day.id);

  IF v_mode = 'field' AND v_plan.id IS NULL THEN
    INSERT INTO notifications (user_id, title, message, type, is_read)
    SELECT h, 'Field sign-in to confirm',
           trim(v_prof.first_name || ' ' || v_prof.last_name) || ' signed in for field work: ' || v_place
             || '. Confirm it on Attendance Review.', 'attendance', false
    FROM public.department_hods(v_uid) h;
  END IF;

  SELECT * INTO v_day FROM attendance_records WHERE id = v_day.id;
  RETURN v_day;
END;
$$;

NOTIFY pgrst, 'reload schema';

-- Check: the office used for sign-in (should be Kandanda House only)
SELECT id, name, latitude, longitude, radius, is_active FROM office_locations ORDER BY is_active DESC, name;
