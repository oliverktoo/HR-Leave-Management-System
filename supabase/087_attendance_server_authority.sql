-- Migration 087: Attendance — the server decides (sign-in / sign-out trust gaps)
-- ─────────────────────────────────────────────────────────────────────────────
-- Before: the phone/browser checked the office location, worked out "late",
-- supplied the date, and staff could INSERT/UPDATE their own attendance rows
-- directly (any time, any hours). Attendance now feeds payroll, so:
--
-- 1. Staff can no longer write attendance_records directly. HR admin / super
--    admin keep full access for corrections.
-- 2. attendance_sign_in(lat, lng, accuracy, selfie, …): the server sets the
--    time and date (Africa/Nairobi), checks the distance to the nearest active
--    office (when geofencing is on), works out late/present from the rota or
--    the attendance settings, and requires a selfie (FKF decision: every
--    sign-in). An offline sign-in (phone had no signal) keeps the phone's time
--    but is marked for review.
-- 3. attendance_sign_out(lat, lng, accuracy): allowed from anywhere — a
--    sign-out away from the office is recorded and noted, never blocked.
-- 4. Missed sign-out: attendance_declare_finish(record, time, reason) — the
--    employee says when they finished; the day is marked for review and its
--    hours only count once their HOD or HR approves (attendance_review).
-- 5. Reminder at 18:45 EAT on weekdays to anyone still signed in.
-- Records under review keep work_hours NULL until approved, so payroll
-- (084 get_payroll_attendance) counts the day as present but not its hours.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS check_in_lat        numeric(10,7),
  ADD COLUMN IF NOT EXISTS check_in_lng        numeric(10,7),
  ADD COLUMN IF NOT EXISTS check_in_accuracy   numeric(8,2),
  ADD COLUMN IF NOT EXISTS check_in_office_id  integer,
  ADD COLUMN IF NOT EXISTS check_in_distance_m integer,
  ADD COLUMN IF NOT EXISTS check_out_lat       numeric(10,7),
  ADD COLUMN IF NOT EXISTS check_out_lng       numeric(10,7),
  ADD COLUMN IF NOT EXISTS check_out_accuracy  numeric(8,2),
  ADD COLUMN IF NOT EXISTS check_out_away      boolean,
  ADD COLUMN IF NOT EXISTS is_offline_sync     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS needs_review        boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS review_reason       text,
  ADD COLUMN IF NOT EXISTS declared_reason     text,
  ADD COLUMN IF NOT EXISTS reviewed_by         uuid,
  ADD COLUMN IF NOT EXISTS reviewed_at         timestamptz,
  ADD COLUMN IF NOT EXISTS review_decision     text CHECK (review_decision IN ('approved','rejected'));

CREATE INDEX IF NOT EXISTS idx_attendance_needs_review ON public.attendance_records (needs_review) WHERE needs_review;

-- ─── 1. Staff lose direct write access ───────────────────────────────────────
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies
           WHERE schemaname = 'public' AND tablename = 'attendance_records' AND cmd IN ('INSERT','UPDATE','DELETE','ALL')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.attendance_records', p.policyname);
  END LOOP;
END $$;

CREATE POLICY attendance_hr_write ON public.attendance_records FOR ALL TO authenticated
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin']))
  WITH CHECK (public.auth_has_role(ARRAY['hr_admin','super_admin']));

-- The existing BEFORE UPDATE trigger (setup_attendance_system) recomputed
-- work_hours from the sign-out time on every update — it would count a day's
-- hours before anyone reviewed it. Now: under review → no hours; rejected → 0.
CREATE OR REPLACE FUNCTION public.update_attendance_work_hours()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.needs_review THEN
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
DROP TRIGGER IF EXISTS trigger_calculate_work_hours ON public.attendance_records;
CREATE TRIGGER trigger_calculate_work_hours
  BEFORE UPDATE ON public.attendance_records
  FOR EACH ROW EXECUTE FUNCTION public.update_attendance_work_hours();

-- ─── Helpers ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.distance_m(lat1 numeric, lng1 numeric, lat2 numeric, lng2 numeric)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT round(2 * 6371000 * asin(sqrt(
    power(sin(radians((lat2 - lat1)::float8) / 2), 2) +
    cos(radians(lat1::float8)) * cos(radians(lat2::float8)) * power(sin(radians((lng2 - lng1)::float8) / 2), 2)
  )))::integer;
$$;

-- Nearest active office to a point: id, name, distance, allowed distance
-- (radius, widened by the reported GPS accuracy up to 500 m — laptops locate by Wi-Fi)
CREATE OR REPLACE FUNCTION public.nearest_office(p_lat numeric, p_lng numeric, p_accuracy numeric)
RETURNS TABLE (office_id integer, office_name text, distance_m integer, allowed_m integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.name::text, public.distance_m(p_lat, p_lng, o.latitude, o.longitude),
         greatest(o.radius, least(coalesce(p_accuracy, 0), 500)::integer)
  FROM office_locations o
  WHERE o.is_active AND p_lat IS NOT NULL AND p_lng IS NOT NULL
  ORDER BY public.distance_m(p_lat, p_lng, o.latitude, o.longitude)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.geofence_enforced()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  -- via jsonb so this works even where the enforce_geofence column (014) is missing
  SELECT coalesce((SELECT (to_jsonb(s) ->> 'enforce_geofence')::boolean FROM system_settings s ORDER BY s.id LIMIT 1), false);
$$;

-- ─── 2. Sign in ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_sign_in(
  p_lat                numeric DEFAULT NULL,
  p_lng                numeric DEFAULT NULL,
  p_accuracy           numeric DEFAULT NULL,
  p_selfie_url         text    DEFAULT NULL,
  p_face_match_score   float   DEFAULT NULL,
  p_face_verified_auto boolean DEFAULT NULL,
  p_notes              text    DEFAULT NULL,
  p_offline_captured_at timestamptz DEFAULT NULL
)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_prof    record;
  v_time    timestamptz := now();
  v_offline boolean := p_offline_captured_at IS NOT NULL;
  v_date    date;
  v_local   time;
  v_open    record;
  v_office  record;
  v_start   time;
  v_grace   integer;
  v_dayoff  boolean := false;
  v_status  text := 'present';
  v_rec     attendance_records%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT employee_id, first_name, last_name, is_active INTO v_prof FROM users_profile WHERE id = v_uid;
  IF NOT FOUND OR NOT coalesce(v_prof.is_active, true) THEN RAISE EXCEPTION 'Your staff profile is not active'; END IF;

  IF v_offline THEN
    IF p_offline_captured_at > now() + interval '5 minutes' OR p_offline_captured_at < now() - interval '24 hours' THEN
      RAISE EXCEPTION 'Offline sign-ins must be sent within 24 hours';
    END IF;
    v_time := least(p_offline_captured_at, now());
  ELSIF coalesce(trim(p_selfie_url), '') = '' THEN
    RAISE EXCEPTION 'A selfie is required to sign in';
  END IF;

  v_date  := (v_time AT TIME ZONE 'Africa/Nairobi')::date;
  v_local := (v_time AT TIME ZONE 'Africa/Nairobi')::time;

  SELECT id, check_out_time INTO v_open FROM attendance_records WHERE user_id = v_uid AND date = v_date;
  IF FOUND THEN
    IF v_open.check_out_time IS NULL THEN RAISE EXCEPTION 'You are already signed in today. Sign out first.';
    ELSE RAISE EXCEPTION 'You have already signed in and out today'; END IF;
  END IF;

  SELECT * INTO v_office FROM public.nearest_office(p_lat, p_lng, p_accuracy);
  IF public.geofence_enforced() AND NOT v_offline THEN
    IF p_lat IS NULL OR p_lng IS NULL THEN
      RAISE EXCEPTION 'Your location is needed to sign in. Allow location access and try again.';
    END IF;
    IF v_office.office_id IS NULL THEN RAISE EXCEPTION 'No office location is set up. Contact HR.'; END IF;
    IF v_office.distance_m > v_office.allowed_m THEN
      RAISE EXCEPTION 'You are % m from % — sign in at the office (within % m).',
        v_office.distance_m, v_office.office_name, v_office.allowed_m;
    END IF;
  END IF;

  -- Late or on time: today's rota shift if there is one, else the attendance settings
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
    check_in_lat, check_in_lng, check_in_accuracy, check_in_office_id, check_in_distance_m,
    is_offline_sync, needs_review, review_reason
  ) VALUES (
    v_uid, v_prof.employee_id, trim(v_prof.first_name || ' ' || v_prof.last_name), v_time, v_date, v_status,
    CASE WHEN v_office.office_id IS NOT NULL THEN v_office.office_name || ' (' || v_office.distance_m || ' m)'
         WHEN p_lat IS NOT NULL THEN round(p_lat, 5) || ', ' || round(p_lng, 5) END,
    nullif(trim(p_notes), ''),
    nullif(trim(p_selfie_url), ''), p_face_match_score, p_face_verified_auto,
    p_lat, p_lng, p_accuracy, v_office.office_id, v_office.distance_m,
    v_offline, v_offline, CASE WHEN v_offline THEN 'Signed in offline — time taken from the phone' END
  ) RETURNING * INTO v_rec;
  RETURN v_rec;
END;
$$;

-- ─── 3. Sign out (from anywhere) ─────────────────────────────────────────────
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
  v_rec    attendance_records%ROWTYPE;
  v_office record;
  v_away   boolean;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

  SELECT * INTO v_rec FROM attendance_records
  WHERE user_id = v_uid AND date = v_today AND check_out_time IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM attendance_records WHERE user_id = v_uid AND date < v_today
               AND check_out_time IS NULL AND date >= v_today - 14) THEN
      RAISE EXCEPTION 'You did not sign out on an earlier day. Tell us when you finished that day first.';
    END IF;
    RAISE EXCEPTION 'You are not signed in today';
  END IF;

  SELECT * INTO v_office FROM public.nearest_office(p_lat, p_lng, p_accuracy);
  v_away := CASE WHEN v_office.office_id IS NULL THEN NULL ELSE v_office.distance_m > v_office.allowed_m END;

  UPDATE attendance_records SET
    check_out_time     = now(),
    work_hours         = CASE WHEN needs_review THEN NULL
                              ELSE round((extract(epoch FROM now() - check_in_time) / 3600.0)::numeric, 2) END,
    check_out_lat      = p_lat,
    check_out_lng      = p_lng,
    check_out_accuracy = p_accuracy,
    check_out_away     = v_away,
    notes              = concat_ws(' · ', notes, nullif(trim(p_notes), ''),
                           CASE WHEN v_away THEN 'Signed out away from the office (' || v_office.distance_m || ' m from ' || v_office.office_name || ')' END),
    updated_at         = now()
  WHERE id = v_rec.id
  RETURNING * INTO v_rec;
  RETURN v_rec;
END;
$$;

-- ─── 4. Missed sign-out: declare, then HOD/HR review ─────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_declare_finish(p_record_id uuid, p_finish timestamptz, p_reason text)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec   attendance_records%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
BEGIN
  SELECT * INTO v_rec FROM attendance_records WHERE id = p_record_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attendance record not found'; END IF;
  IF v_rec.check_out_time IS NOT NULL THEN RAISE EXCEPTION 'This day already has a sign-out time'; END IF;
  IF v_rec.date >= v_today THEN RAISE EXCEPTION 'Sign out normally for today'; END IF;
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Say briefly why you did not sign out'; END IF;
  IF p_finish <= v_rec.check_in_time OR (p_finish AT TIME ZONE 'Africa/Nairobi')::date <> v_rec.date THEN
    RAISE EXCEPTION 'The finish time must be later than your sign-in, on the same day';
  END IF;

  UPDATE attendance_records SET
    check_out_time  = p_finish,
    work_hours      = NULL,                      -- counted once approved
    needs_review    = true,
    review_reason   = concat_ws('; ', review_reason, 'Missed sign-out — finish time given by the employee'),
    declared_reason = trim(p_reason),
    updated_at      = now()
  WHERE id = p_record_id
  RETURNING * INTO v_rec;
  RETURN v_rec;
END;
$$;

-- Approve or reject a record under review. HR admin / super admin, or the HOD
-- of the employee's department — never the employee themselves.
CREATE OR REPLACE FUNCTION public.attendance_review(
  p_record_id uuid, p_approve boolean, p_check_out timestamptz DEFAULT NULL, p_note text DEFAULT NULL)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec  attendance_records%ROWTYPE;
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

  v_out := coalesce(p_check_out, v_rec.check_out_time);
  IF v_out IS NOT NULL AND v_out <= v_rec.check_in_time THEN RAISE EXCEPTION 'Sign-out must be after sign-in'; END IF;

  UPDATE attendance_records SET
    needs_review    = false,
    review_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
    reviewed_by     = auth.uid(),
    reviewed_at     = now(),
    check_out_time  = v_out,
    work_hours      = CASE WHEN NOT p_approve OR v_out IS NULL THEN CASE WHEN p_approve THEN NULL ELSE 0 END
                           ELSE round((extract(epoch FROM v_out - check_in_time) / 3600.0)::numeric, 2) END,
    status          = CASE WHEN NOT p_approve AND is_offline_sync THEN 'absent' ELSE status END,
    notes           = concat_ws(' · ', notes, nullif(trim(p_note), '')),
    updated_at      = now()
  WHERE id = p_record_id
  RETURNING * INTO v_rec;
  RETURN v_rec;
END;
$$;

-- ─── 5. End-of-day reminder ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.remind_open_sign_ins()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT a.user_id, 'Still signed in',
         'You have not signed out today. Sign out when you finish — you can do it from anywhere.', 'attendance', false
  FROM attendance_records a
  WHERE a.date = (now() AT TIME ZONE 'Africa/Nairobi')::date AND a.check_out_time IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN PERFORM cron.unschedule('remind_open_sign_ins'); EXCEPTION WHEN OTHERS THEN NULL; END;
    PERFORM cron.schedule('remind_open_sign_ins', '45 15 * * 1-5', 'SELECT public.remind_open_sign_ins()');  -- 18:45 EAT
  END IF;
END $$;

-- ─── Grants ──────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.attendance_sign_in(numeric, numeric, numeric, text, float, boolean, text, timestamptz) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.attendance_sign_out(numeric, numeric, numeric, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.attendance_declare_finish(uuid, timestamptz, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.attendance_review(uuid, boolean, timestamptz, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.remind_open_sign_ins() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nearest_office(numeric, numeric, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.geofence_enforced() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_sign_in(numeric, numeric, numeric, text, float, boolean, text, timestamptz) TO authenticated;
GRANT EXECUTE ON FUNCTION public.attendance_sign_out(numeric, numeric, numeric, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.attendance_declare_finish(uuid, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.attendance_review(uuid, boolean, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.nearest_office(numeric, numeric, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.geofence_enforced() TO authenticated;

-- The old functions trusted the phone's date and late status. Retire them so an
-- outdated app cannot use them (staff must update the app / refresh the page).
-- (Every overload, whatever its exact signature on this database; the server-side
-- service role keeps access.)
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname IN ('server_clock_in', 'server_clock_out')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    END IF;
  END LOOP;
END $$;

-- Which offices count (FKF decision: Kandanda House only) — check this list
SELECT id, name, latitude, longitude, radius, is_active FROM public.office_locations ORDER BY is_active DESC, name;
