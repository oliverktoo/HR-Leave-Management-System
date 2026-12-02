-- 095: Keep the first part of a day begun before sessions existed
--
-- Reported 2 Dec 2026: signing in again "deleted the earlier session". Cause
-- (088): a day record created before attendance_sessions existed had its
-- morning on the record only. The next sign-in added a session, and the day's
-- times and hours were rebuilt from sessions alone — so the morning vanished.
--
--  1. Sign-in (replaces 094's): when a day has a record but no sessions yet,
--     its first part is saved as a session before the new one is added.
--  2. One-off repair for days already hit: the lost first part is put back as
--     a session starting when the day record was created (the original sign-in
--     time). The finish time was overwritten, so the session ends at the last
--     time the person was seen at the office if known, else 1 minute after the
--     start, and is marked for review: the HOD or HR enters the real finish on
--     Attendance Review. (Your own day must be reviewed by someone else.)
--
-- Run after 094. Safe to run more than once. Ends by listing what it restored.

-- ─── 1. Sign-in keeps a pre-session day's first part ────────────────────────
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
  ELSIF v_day.check_in_time IS NOT NULL AND v_day.check_out_time > v_day.check_in_time
        AND NOT EXISTS (SELECT 1 FROM attendance_sessions WHERE record_id = v_day.id) THEN
    -- 095: a day begun before sessions existed — keep its first part as a
    -- session, or the day's times would be rebuilt from the new session only
    INSERT INTO attendance_sessions (record_id, user_id, date, mode, place, started_at, ended_at,
                                     start_lat, start_lng, selfie_url, notes)
    VALUES (v_day.id, v_uid, v_day.date,
            CASE WHEN v_day.location LIKE 'Field:%' THEN 'field' WHEN v_day.location = 'Remote' THEN 'remote' ELSE 'office' END,
            CASE WHEN v_day.location LIKE 'Field:%' THEN nullif(trim(substr(v_day.location, 7)), '') END,
            v_day.check_in_time, v_day.check_out_time,
            (to_jsonb(v_day) ->> 'check_in_lat')::numeric, (to_jsonb(v_day) ->> 'check_in_lng')::numeric,
            (to_jsonb(v_day) ->> 'selfie_url'), 'Signed in before sessions were introduced');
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

-- ─── 2. Repair days already affected ────────────────────────────────────────
-- Affected: the record was created well before its first session, and no
-- session starts near the record's creation (the original sign-in).
DO $$
DECLARE
  r       record;
  v_end   timestamptz;
BEGIN
  FOR r IN
    SELECT a.*, (SELECT min(s.started_at) FROM attendance_sessions s WHERE s.record_id = a.id) AS first_start,
           ((to_jsonb(a) ->> 'last_office_presence'))::timestamptz AS seen
    FROM attendance_records a
    WHERE a.date >= DATE '2026-11-25'
      AND EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.record_id = a.id)
      AND a.created_at < (SELECT min(s.started_at) FROM attendance_sessions s WHERE s.record_id = a.id) - interval '5 minutes'
      AND NOT EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.record_id = a.id
                      AND s.started_at BETWEEN a.created_at - interval '5 minutes' AND a.created_at + interval '5 minutes')
  LOOP
    v_end := CASE WHEN r.seen > r.created_at AND r.seen < r.first_start THEN r.seen
                  ELSE least(r.created_at + interval '1 minute', r.first_start - interval '1 second') END;
    INSERT INTO attendance_sessions (record_id, user_id, date, mode, started_at, ended_at, selfie_url,
                                     needs_review, review_reason, notes)
    VALUES (r.id, r.user_id, r.date, 'office', r.created_at, v_end, r.selfie_url, true,
            'Restored: signed in before the update; finish time was lost — enter the real finish',
            'Restored by 095');
    PERFORM public.att_refresh_day(r.id);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

-- What was restored (read-only)
SELECT a.date, a.employee_name, s.started_at AT TIME ZONE 'Africa/Nairobi' AS restored_start,
       s.ended_at AT TIME ZONE 'Africa/Nairobi' AS provisional_finish, a.needs_review
FROM attendance_sessions s JOIN attendance_records a ON a.id = s.record_id
WHERE s.notes = 'Restored by 095'
ORDER BY a.date, a.employee_name;
