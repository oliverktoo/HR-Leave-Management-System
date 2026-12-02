-- 097: Left the office without signing out
--
-- While someone is signed in as Office and the app is open, it reports the
-- phone's position every 10 minutes. The SERVER decides (not the phone):
--   * at the office      → "last seen at the office" is updated
--   * away from it       → the time they were first seen away is noted; after
--                          30 minutes away (attendance_settings.away_flag_minutes)
--                          the session is flagged: its hours are held and the
--                          HOD (or HR if no HOD is at work) confirms or corrects
--                          the finish time on Attendance Review. The employee
--                          is told, so they can sign out or switch to Field.
--   * back within 30 min → nothing is flagged (a quick errand)
--   * poor GPS (> 200 m) → ignored, proves nothing either way
--   * no location        → the app asks "Still at the office?" every 2 hours;
--                          "Yes" is recorded as a confirmation without location
--                          (shown to reviewers), "I've left" takes them to sign out.
--
-- Also:
--   * update_last_office_presence / flag_presence_gaps are closed: the first let
--     any user mark ANY user as present from the phone's say-so.
--   * the 20:00 auto sign-out job (058) is retired. Since 088 it stamped a
--     sign-out on the day but left the session open, so the next morning the
--     person could neither sign in, sign out nor give their finish time. The
--     087 flow handles missed sign-outs (finish time given next day, HOD
--     confirms). Days it left half-closed are repaired below.
--
-- Run after 096. Safe to run more than once.

-- ─── 1. Columns ──────────────────────────────────────────────────────────────
ALTER TABLE public.attendance_sessions
  ADD COLUMN IF NOT EXISTS last_seen_at             timestamptz,   -- last ping AT the office
  ADD COLUMN IF NOT EXISTS last_ping_at             timestamptz,   -- last ping of any kind
  ADD COLUMN IF NOT EXISTS away_since               timestamptz,   -- first ping away (cleared on return)
  ADD COLUMN IF NOT EXISTS away_lat                 numeric(10,7),
  ADD COLUMN IF NOT EXISTS away_lng                 numeric(10,7),
  ADD COLUMN IF NOT EXISTS away_distance_m          integer,
  ADD COLUMN IF NOT EXISTS away_flagged             boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS confirmed_no_location_at timestamptz;   -- "Still at the office? Yes" without GPS

ALTER TABLE public.attendance_settings
  ADD COLUMN IF NOT EXISTS away_flag_minutes integer NOT NULL DEFAULT 30;

-- ─── 2. The presence check ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.attendance_presence_ping(
  p_lat numeric DEFAULT NULL, p_lng numeric DEFAULT NULL, p_accuracy numeric DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  s        attendance_sessions%ROWTYPE;
  o        record;
  v_uid    uuid := auth.uid();
  v_limit  integer;
  v_name   text;
  v_to     uuid[];
  v_since  timestamptz;
  v_tz     text := 'Africa/Nairobi';
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT * INTO s FROM attendance_sessions WHERE user_id = v_uid AND ended_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'not_signed_in'); END IF;

  IF s.mode <> 'office' THEN
    UPDATE attendance_sessions SET last_ping_at = now() WHERE id = s.id;
    RETURN jsonb_build_object('state', 'not_office', 'mode', s.mode);
  END IF;

  IF p_lat IS NULL OR p_lng IS NULL THEN          -- "Still at the office? Yes" with no location
    UPDATE attendance_sessions SET last_ping_at = now(), confirmed_no_location_at = now() WHERE id = s.id;
    RETURN jsonb_build_object('state', 'confirmed_no_location');
  END IF;

  IF p_accuracy IS NOT NULL AND p_accuracy > 200 THEN
    UPDATE attendance_sessions SET last_ping_at = now() WHERE id = s.id;
    RETURN jsonb_build_object('state', 'inconclusive');
  END IF;

  SELECT * INTO o FROM public.nearest_office(p_lat, p_lng, p_accuracy);
  IF o.office_id IS NOT NULL AND o.distance_m <= o.allowed_m THEN
    UPDATE attendance_sessions SET last_seen_at = now(), last_ping_at = now(),
      away_since = NULL, away_lat = NULL, away_lng = NULL, away_distance_m = NULL
    WHERE id = s.id;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'last_office_presence') THEN
      EXECUTE 'UPDATE public.attendance_records SET last_office_presence = now() WHERE id = $1' USING s.record_id;
    END IF;
    RETURN jsonb_build_object('state', 'at_office', 'office', o.office_name);
  END IF;

  -- Away from the office
  v_since := coalesce(s.away_since, now());
  UPDATE attendance_sessions SET last_ping_at = now(), away_since = v_since,
    away_lat = p_lat, away_lng = p_lng, away_distance_m = o.distance_m
  WHERE id = s.id;

  SELECT coalesce(max(a.away_flag_minutes), 30) INTO v_limit FROM attendance_settings a;
  IF NOT s.away_flagged AND now() - v_since >= make_interval(mins => v_limit) THEN
    UPDATE attendance_sessions SET away_flagged = true, needs_review = true,
      review_reason = concat_ws('; ', review_reason,
        'Away from the office since ' || to_char(v_since AT TIME ZONE v_tz, 'HH24:MI')
          || coalesce(' (' || CASE WHEN o.distance_m >= 1000 THEN round(o.distance_m / 1000.0, 1) || ' km' ELSE o.distance_m || ' m' END || ' away)', '')
          || ' while signed in as Office'
          || coalesce('; last seen at the office ' || to_char(s.last_seen_at AT TIME ZONE v_tz, 'HH24:MI'), ''))
    WHERE id = s.id;
    PERFORM public.att_refresh_day(s.record_id);

    SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = v_uid;
    SELECT array_agg(h) INTO v_to FROM public.department_hods_available(v_uid, (now() AT TIME ZONE v_tz)::date) h;
    IF v_to IS NULL THEN SELECT array_agg(h) INTO v_to FROM public.hr_admin_ids() h WHERE h <> v_uid; END IF;
    INSERT INTO notifications (user_id, title, message, type, is_read)
    SELECT u, 'Left the office while signed in',
           v_name || ' has been away from the office since ' || to_char(v_since AT TIME ZONE v_tz, 'HH24:MI')
             || ' but is still signed in as Office. Confirm or correct it on Attendance Review.', 'attendance', false
    FROM unnest(v_to) u;
    INSERT INTO notifications (user_id, title, message, type, is_read)
    VALUES (v_uid, 'Are you still at work?',
            'You seem to have left the office at ' || to_char(v_since AT TIME ZONE v_tz, 'HH24:MI')
              || ' but you are still signed in. Sign out, or sign in as Field if you are working elsewhere. Your HOD will confirm today''s hours.',
            'attendance', false);
    RETURN jsonb_build_object('state', 'away', 'away_since', v_since, 'flagged', true);
  END IF;

  RETURN jsonb_build_object('state', 'away', 'away_since', v_since, 'flagged', s.away_flagged,
                            'minutes_left', greatest(0, v_limit - floor(extract(epoch FROM now() - v_since) / 60)::int));
END;
$$;

REVOKE ALL ON FUNCTION public.attendance_presence_ping(numeric, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_presence_ping(numeric, numeric, numeric) TO authenticated;

-- ─── 3. Close the old phone-trusting presence functions ─────────────────────
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname IN ('update_last_office_presence', 'flag_presence_gaps')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
  END LOOP;
END $$;

-- ─── 4. Retire the 20:00 auto sign-out and repair the days it half-closed ───
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN PERFORM cron.unschedule('auto_checkout_absent_staff'); EXCEPTION WHEN OTHERS THEN NULL; END;
  END IF;
END $$;

DO $$
DECLARE r record;
BEGIN
  -- A day with an open session must not show a sign-out time
  FOR r IN SELECT DISTINCT s.record_id FROM attendance_sessions s
           JOIN attendance_records a ON a.id = s.record_id
           WHERE s.ended_at IS NULL AND a.check_out_time IS NOT NULL
  LOOP
    PERFORM public.att_refresh_day(r.record_id);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

-- Check: days still waiting for a finish time (sessions left open)
SELECT a.date, a.employee_name, s.mode, s.started_at AT TIME ZONE 'Africa/Nairobi' AS signed_in,
       s.last_seen_at AT TIME ZONE 'Africa/Nairobi' AS last_seen_at_office
FROM attendance_sessions s JOIN attendance_records a ON a.id = s.record_id
WHERE s.ended_at IS NULL ORDER BY a.date, a.employee_name;
