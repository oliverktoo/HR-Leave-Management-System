-- Migration 088: Sign-in modes (Office / Field / Remote) and several sessions a day
-- ─────────────────────────────────────────────────────────────────────────────
-- Builds on 087 (server decides time, date, lateness and location).
--
-- attendance_records stays ONE ROW PER DAY (reports and payroll read it) and is
-- now a summary of attendance_sessions:
--   check_in_time  = first session start      check_out_time = last session end
--                                              (NULL while a session is open)
--   work_hours     = sum of sessions that count (closed, not waiting for review,
--                    not rejected)            needs_review = any session waiting
--
-- Modes (FKF decisions, 2026-12-02):
--   office  geofenced to an active office (when enforcement is on); counts now
--   field   any place, GPS + a short "where and what"; the HOD is notified at
--           once and confirms — hours count once confirmed
--   remote  only for staff with a standing permission from their HOD/HR
-- A selfie is required for every sign-in (except an offline one, which is
-- reviewed). HODs get a weekday-morning reminder when items wait for them.
-- ─────────────────────────────────────────────────────────────────────────────

-- ─── Remote-work permission (standing, per person) ──────────────────────────
ALTER TABLE public.users_profile
  ADD COLUMN IF NOT EXISTS remote_work_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS remote_work_note    text;

-- ─── Sessions ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.attendance_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id          uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE CASCADE,
  user_id            uuid NOT NULL,
  date               date NOT NULL,
  mode               text NOT NULL CHECK (mode IN ('office','field','remote')),
  place              text,                     -- field: "where and what"
  started_at         timestamptz NOT NULL,
  ended_at           timestamptz,
  start_lat          numeric(10,7), start_lng numeric(10,7), start_accuracy numeric(8,2),
  office_id          integer,
  distance_m         integer,
  end_lat            numeric(10,7), end_lng numeric(10,7), end_accuracy numeric(8,2),
  end_away           boolean,
  selfie_url         text,
  face_match_score   float,
  face_verified_auto boolean,
  is_offline         boolean NOT NULL DEFAULT false,
  needs_review       boolean NOT NULL DEFAULT false,
  review_reason      text,
  declared_reason    text,
  review_decision    text CHECK (review_decision IN ('approved','rejected')),
  reviewed_by        uuid,
  reviewed_at        timestamptz,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_end_after_start CHECK (ended_at IS NULL OR ended_at > started_at)
);
CREATE INDEX IF NOT EXISTS idx_att_sessions_record ON public.attendance_sessions (record_id);
CREATE INDEX IF NOT EXISTS idx_att_sessions_user_date ON public.attendance_sessions (user_id, date);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session_per_user ON public.attendance_sessions (user_id) WHERE ended_at IS NULL;

ALTER TABLE public.attendance_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_sessions FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.attendance_sessions FROM authenticated;   -- functions only
GRANT SELECT ON public.attendance_sessions TO authenticated;
DROP POLICY IF EXISTS attendance_sessions_read ON public.attendance_sessions;
CREATE POLICY attendance_sessions_read ON public.attendance_sessions FOR SELECT TO authenticated USING (
  user_id = auth.uid()
  OR public.auth_has_role(ARRAY['hr_admin','super_admin','ceo','auditor'])
  OR (public.auth_has_role(ARRAY['hod']) AND EXISTS (
        SELECT 1 FROM public.users_profile me JOIN public.users_profile emp ON emp.department_id = me.department_id
        WHERE me.id = auth.uid() AND emp.id = attendance_sessions.user_id))
);

-- ─── Day summary ─────────────────────────────────────────────────────────────
-- Hours: a day with sessions sums the sessions that count; older days keep the
-- 087 rule (sign-out minus sign-in; none while under review; 0 if rejected).
CREATE OR REPLACE FUNCTION public.update_attendance_work_hours()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.record_id = NEW.id) THEN
    NEW.work_hours := (
      SELECT round((sum(extract(epoch FROM s.ended_at - s.started_at)) / 3600.0)::numeric, 2)
      FROM attendance_sessions s
      WHERE s.record_id = NEW.id AND s.ended_at IS NOT NULL AND NOT s.needs_review
        AND s.review_decision IS DISTINCT FROM 'rejected');
  ELSIF NEW.needs_review THEN
    NEW.work_hours := NULL;
  ELSIF NEW.review_decision = 'rejected' THEN
    NEW.work_hours := 0;
  ELSIF NEW.check_out_time IS NOT NULL THEN
    NEW.work_hours := round((extract(epoch FROM NEW.check_out_time - NEW.check_in_time) / 3600.0)::numeric, 2);
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.att_refresh_day(p_record_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE attendance_records r SET
    check_in_time  = s.first_start,
    check_out_time = CASE WHEN s.open_count = 0 THEN s.last_end END,
    needs_review   = s.pending > 0,
    review_reason  = s.reasons,
    status         = CASE WHEN s.all_rejected THEN 'absent'
                          WHEN r.status = 'absent' AND NOT s.all_rejected THEN 'present' ELSE r.status END
  FROM (
    SELECT min(started_at) AS first_start, max(ended_at) AS last_end,
           count(*) FILTER (WHERE ended_at IS NULL) AS open_count,
           count(*) FILTER (WHERE needs_review) AS pending,
           string_agg(review_reason, '; ' ORDER BY started_at) FILTER (WHERE needs_review) AS reasons,
           bool_and(review_decision IS NOT DISTINCT FROM 'rejected') AS all_rejected
    FROM attendance_sessions WHERE record_id = p_record_id
  ) s
  WHERE r.id = p_record_id AND s.first_start IS NOT NULL;
$$;

-- HODs of a user's department (for notifications)
CREATE OR REPLACE FUNCTION public.department_hods(p_user_id uuid)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT h.id FROM users_profile h JOIN users_profile e ON e.department_id = h.department_id
  WHERE e.id = p_user_id AND h.id <> p_user_id AND coalesce(h.is_active, true)
    AND (h.role = 'hod' OR h.secondary_role = 'hod');
$$;

-- ─── Sign in (replaces 087's version) ───────────────────────────────────────
DROP FUNCTION IF EXISTS public.attendance_sign_in(numeric, numeric, numeric, text, float, boolean, text, timestamptz);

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

  IF v_mode = 'office' THEN
    IF public.geofence_enforced() AND NOT v_offline THEN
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
    IF length(coalesce(v_place, '')) < 3 THEN RAISE EXCEPTION 'Say where you are and what for (e.g. "Nyayo, U-17 match")'; END IF;
    v_reasons := v_reasons || ('Field: ' || v_place || ' — confirm');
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
    IF NOT coalesce(v_dayoff, false) AND v_start IS NOT NULL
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

  IF v_mode = 'field' THEN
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

-- ─── Sign out of the current session (from anywhere) ────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_sign_out(
  p_lat numeric DEFAULT NULL, p_lng numeric DEFAULT NULL, p_accuracy numeric DEFAULT NULL, p_notes text DEFAULT NULL)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  v_today  date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
  v_sess   attendance_sessions%ROWTYPE;
  v_rec    attendance_records%ROWTYPE;
  v_office record;
  v_away   boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT * INTO v_office FROM public.nearest_office(p_lat, p_lng, p_accuracy);
  v_away := CASE WHEN v_office.office_id IS NULL THEN NULL ELSE v_office.distance_m > v_office.allowed_m END;

  SELECT * INTO v_sess FROM attendance_sessions WHERE user_id = v_uid AND ended_at IS NULL FOR UPDATE;
  IF FOUND AND v_sess.date < v_today THEN
    RAISE EXCEPTION 'You did not sign out on an earlier day. Tell us when you finished that day first.';
  END IF;

  IF NOT FOUND THEN
    -- A day started before sessions existed (087): close it the 087 way
    SELECT * INTO v_rec FROM attendance_records
    WHERE user_id = v_uid AND date = v_today AND check_out_time IS NULL
      AND NOT EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.record_id = attendance_records.id) FOR UPDATE;
    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM attendance_records WHERE user_id = v_uid AND date < v_today AND date >= v_today - 14
                 AND check_out_time IS NULL) THEN
        RAISE EXCEPTION 'You did not sign out on an earlier day. Tell us when you finished that day first.';
      END IF;
      RAISE EXCEPTION 'You are not signed in';
    END IF;
    UPDATE attendance_records SET check_out_time = now(), check_out_lat = p_lat, check_out_lng = p_lng,
      check_out_accuracy = p_accuracy, check_out_away = v_away, notes = concat_ws(' · ', notes, nullif(trim(p_notes), ''))
    WHERE id = v_rec.id RETURNING * INTO v_rec;
    RETURN v_rec;
  END IF;

  UPDATE attendance_sessions SET
    ended_at = now(), end_lat = p_lat, end_lng = p_lng, end_accuracy = p_accuracy,
    end_away = CASE WHEN mode = 'office' THEN v_away END,
    notes = concat_ws(' · ', notes, nullif(trim(p_notes), ''),
      CASE WHEN mode = 'office' AND v_away THEN 'Signed out away from the office (' || v_office.distance_m || ' m from ' || v_office.office_name || ')' END)
  WHERE id = v_sess.id;

  UPDATE attendance_records SET check_out_lat = p_lat, check_out_lng = p_lng, check_out_accuracy = p_accuracy,
    check_out_away = CASE WHEN v_sess.mode = 'office' THEN v_away END,
    notes = concat_ws(' · ', notes, CASE WHEN v_sess.mode = 'office' AND v_away
      THEN 'Signed out away from the office (' || v_office.distance_m || ' m from ' || v_office.office_name || ')' END)
  WHERE id = v_sess.record_id;
  PERFORM public.att_refresh_day(v_sess.record_id);

  SELECT * INTO v_rec FROM attendance_records WHERE id = v_sess.record_id;
  RETURN v_rec;
END;
$$;

-- ─── Missed sign-out: close the day's open session with the employee's time ─
CREATE OR REPLACE FUNCTION public.attendance_declare_finish(p_record_id uuid, p_finish timestamptz, p_reason text)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec   attendance_records%ROWTYPE;
  v_sess  attendance_sessions%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
BEGIN
  SELECT * INTO v_rec FROM attendance_records WHERE id = p_record_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attendance record not found'; END IF;
  IF v_rec.check_out_time IS NOT NULL THEN RAISE EXCEPTION 'This day already has a sign-out time'; END IF;
  IF v_rec.date >= v_today THEN RAISE EXCEPTION 'Sign out normally for today'; END IF;
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Say briefly why you did not sign out'; END IF;
  IF (p_finish AT TIME ZONE 'Africa/Nairobi')::date <> v_rec.date THEN
    RAISE EXCEPTION 'The finish time must be later than your sign-in, on the same day';
  END IF;

  SELECT * INTO v_sess FROM attendance_sessions WHERE record_id = p_record_id AND ended_at IS NULL FOR UPDATE;
  IF FOUND THEN
    IF p_finish <= v_sess.started_at THEN RAISE EXCEPTION 'The finish time must be later than your sign-in, on the same day'; END IF;
    UPDATE attendance_sessions SET ended_at = p_finish, needs_review = true, declared_reason = trim(p_reason),
      review_reason = concat_ws('; ', review_reason, 'Missed sign-out — finish time given by the employee')
    WHERE id = v_sess.id;
    UPDATE attendance_records SET declared_reason = trim(p_reason) WHERE id = p_record_id;
    PERFORM public.att_refresh_day(p_record_id);
  ELSE
    -- day without sessions (087)
    IF p_finish <= v_rec.check_in_time THEN RAISE EXCEPTION 'The finish time must be later than your sign-in, on the same day'; END IF;
    UPDATE attendance_records SET check_out_time = p_finish, needs_review = true, declared_reason = trim(p_reason),
      review_reason = concat_ws('; ', review_reason, 'Missed sign-out — finish time given by the employee')
    WHERE id = p_record_id;
  END IF;

  SELECT * INTO v_rec FROM attendance_records WHERE id = p_record_id;
  RETURN v_rec;
END;
$$;

-- ─── Review (HOD of the department or HR; never your own) ───────────────────
-- Decides every session of the day that is waiting (field confirmations,
-- offline sign-ins, declared finish times). p_check_out corrects the end of
-- the day's last waiting session.
CREATE OR REPLACE FUNCTION public.attendance_review(
  p_record_id uuid, p_approve boolean, p_check_out timestamptz DEFAULT NULL, p_note text DEFAULT NULL)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec  attendance_records%ROWTYPE;
  v_last attendance_sessions%ROWTYPE;
  v_dept uuid;
  v_out  timestamptz;
BEGIN
  SELECT * INTO v_rec FROM attendance_records WHERE id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attendance record not found'; END IF;
  IF v_rec.user_id = auth.uid() THEN RAISE EXCEPTION 'You cannot review your own attendance'; END IF;
  SELECT department_id INTO v_dept FROM users_profile WHERE id = v_rec.user_id;
  IF NOT (public.auth_has_role(ARRAY['hr_admin','super_admin'])
          OR (public.auth_has_role(ARRAY['hod'])
              AND EXISTS (SELECT 1 FROM users_profile me WHERE me.id = auth.uid() AND me.department_id = v_dept))) THEN
    RAISE EXCEPTION 'Only HR or the employee''s HOD can review this attendance';
  END IF;
  IF NOT v_rec.needs_review THEN RAISE EXCEPTION 'This record is not waiting for review'; END IF;

  IF EXISTS (SELECT 1 FROM attendance_sessions WHERE record_id = p_record_id) THEN
    IF p_check_out IS NOT NULL THEN
      SELECT * INTO v_last FROM attendance_sessions WHERE record_id = p_record_id AND needs_review
      ORDER BY started_at DESC LIMIT 1;
      IF p_check_out <= v_last.started_at THEN RAISE EXCEPTION 'Sign-out must be after sign-in'; END IF;
      UPDATE attendance_sessions SET ended_at = p_check_out WHERE id = v_last.id;
    END IF;
    UPDATE attendance_sessions SET needs_review = false,
      review_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      reviewed_by = auth.uid(), reviewed_at = now()
    WHERE record_id = p_record_id AND needs_review;
    UPDATE attendance_records SET review_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      reviewed_by = auth.uid(), reviewed_at = now(), notes = concat_ws(' · ', notes, nullif(trim(p_note), ''))
    WHERE id = p_record_id;
    PERFORM public.att_refresh_day(p_record_id);
  ELSE
    v_out := coalesce(p_check_out, v_rec.check_out_time);
    IF v_out IS NOT NULL AND v_out <= v_rec.check_in_time THEN RAISE EXCEPTION 'Sign-out must be after sign-in'; END IF;
    UPDATE attendance_records SET needs_review = false,
      review_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      reviewed_by = auth.uid(), reviewed_at = now(), check_out_time = v_out,
      status = CASE WHEN NOT p_approve AND is_offline_sync THEN 'absent' ELSE status END,
      notes = concat_ws(' · ', notes, nullif(trim(p_note), ''))
    WHERE id = p_record_id;
  END IF;

  SELECT * INTO v_rec FROM attendance_records WHERE id = p_record_id;
  RETURN v_rec;
END;
$$;

-- ─── Remote-work permission (HR, or the HOD of the person's department) ─────
CREATE OR REPLACE FUNCTION public.set_remote_work_permission(p_user_id uuid, p_allowed boolean, p_note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_dept uuid;
BEGIN
  SELECT department_id INTO v_dept FROM users_profile WHERE id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  IF p_user_id = auth.uid() THEN RAISE EXCEPTION 'You cannot set your own remote-work permission'; END IF;
  IF NOT (public.auth_has_role(ARRAY['hr_admin','super_admin'])
          OR (public.auth_has_role(ARRAY['hod'])
              AND EXISTS (SELECT 1 FROM users_profile me WHERE me.id = auth.uid() AND me.department_id = v_dept))) THEN
    RAISE EXCEPTION 'Only HR or the employee''s HOD can change remote-work permission';
  END IF;
  UPDATE users_profile SET remote_work_allowed = p_allowed,
    remote_work_note = CASE WHEN p_allowed THEN nullif(trim(p_note), '') END
  WHERE id = p_user_id;
END;
$$;

-- ─── Morning reminder to HODs with items waiting ────────────────────────────
CREATE OR REPLACE FUNCTION public.remind_pending_attendance_reviews()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT h.hod, 'Attendance to review',
         h.items || ' attendance item' || CASE WHEN h.items > 1 THEN 's' ELSE '' END
           || ' in your department ' || CASE WHEN h.items > 1 THEN 'are' ELSE 'is' END
           || ' waiting for you on Attendance Review.', 'attendance', false
  FROM (
    SELECT hod, count(*) AS items
    FROM attendance_records a CROSS JOIN LATERAL public.department_hods(a.user_id) hod
    WHERE a.needs_review GROUP BY hod
  ) h;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN PERFORM cron.unschedule('remind_pending_attendance_reviews'); EXCEPTION WHEN OTHERS THEN NULL; END;
    PERFORM cron.schedule('remind_pending_attendance_reviews', '0 5 * * 1-5', 'SELECT public.remind_pending_attendance_reviews()');  -- 08:00 EAT
  END IF;
END $$;

-- ─── Grants ──────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.attendance_sign_in(text, numeric, numeric, numeric, text, float, boolean, text, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_sign_in(text, numeric, numeric, numeric, text, float, boolean, text, text, timestamptz) TO authenticated;
REVOKE ALL ON FUNCTION public.set_remote_work_permission(uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_remote_work_permission(uuid, boolean, text) TO authenticated;
REVOKE ALL ON FUNCTION public.att_refresh_day(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.department_hods(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remind_pending_attendance_reviews() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
