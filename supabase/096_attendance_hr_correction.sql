-- 096: HR corrections change the worked hours
--
-- Reported: after HR corrects an employee's sign-in/sign-out time on
-- Attendance Records, the worked hours do not change. Cause: since 088 a day's
-- hours are the sum of its sessions; the edit changed the day record's times
-- but not the sessions under it (and the next recalculation put the old
-- times back).
--
-- attendance_correct_day(record, sign-in, sign-out, status, reason):
--   * HR / super admin only, never your own day, a reason is required.
--   * Day with sessions: the first session's start becomes the sign-in, the
--     last session's end the sign-out (closing it if still open); the day's
--     times and hours are then rebuilt from the sessions. The sessions HR
--     corrected count as approved.
--   * Day from before sessions: the day's own times are set.
--   * The correction is noted on the day (who, when, why) and the employee is
--     told.
--
-- Run after 095. Safe to run more than once.

CREATE OR REPLACE FUNCTION public.attendance_correct_day(
  p_record_id uuid,
  p_check_in  timestamptz,
  p_check_out timestamptz DEFAULT NULL,
  p_status    text        DEFAULT NULL,
  p_reason    text        DEFAULT NULL)
RETURNS public.attendance_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r       attendance_records%ROWTYPE;
  v_first attendance_sessions%ROWTYPE;
  v_last  attendance_sessions%ROWTYPE;
  v_n     integer;
  v_me    text;
  v_tz    text := 'Africa/Nairobi';
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN
    RAISE EXCEPTION 'Only HR can correct attendance';
  END IF;
  SELECT * INTO r FROM attendance_records WHERE id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attendance record not found'; END IF;
  IF r.user_id = auth.uid() THEN RAISE EXCEPTION 'Another HR person must correct your own attendance'; END IF;
  IF length(coalesce(trim(p_reason), '')) < 3 THEN RAISE EXCEPTION 'Give a reason for the correction'; END IF;
  IF p_check_in IS NULL THEN RAISE EXCEPTION 'Give the sign-in time'; END IF;
  IF (p_check_in AT TIME ZONE v_tz)::date <> r.date THEN
    RAISE EXCEPTION 'The sign-in must be on % (the day being corrected)', to_char(r.date, 'Dy DD Mon');
  END IF;
  IF p_check_out IS NOT NULL THEN
    IF p_check_out <= p_check_in THEN RAISE EXCEPTION 'Sign-out must be after sign-in'; END IF;
    IF (p_check_out AT TIME ZONE v_tz)::date > r.date + 1 THEN RAISE EXCEPTION 'Sign-out cannot be more than a day later'; END IF;
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('present', 'late', 'half_day', 'absent') THEN
    RAISE EXCEPTION 'Status must be present, late, half day or absent';
  END IF;

  SELECT count(*) INTO v_n FROM attendance_sessions WHERE record_id = r.id;
  IF v_n > 0 THEN
    SELECT * INTO v_first FROM attendance_sessions WHERE record_id = r.id ORDER BY started_at ASC  LIMIT 1;
    SELECT * INTO v_last  FROM attendance_sessions WHERE record_id = r.id ORDER BY started_at DESC LIMIT 1;
    IF v_n > 1 THEN
      IF v_first.ended_at IS NOT NULL AND p_check_in >= v_first.ended_at THEN
        RAISE EXCEPTION 'The sign-in must be before the first session ended (%). This day has % sessions.',
          to_char(v_first.ended_at AT TIME ZONE v_tz, 'HH24:MI'), v_n;
      END IF;
      IF p_check_out IS NOT NULL AND p_check_out <= v_last.started_at THEN
        RAISE EXCEPTION 'The sign-out must be after the last session started (%). This day has % sessions.',
          to_char(v_last.started_at AT TIME ZONE v_tz, 'HH24:MI'), v_n;
      END IF;
    ELSIF p_check_out IS NULL AND v_first.ended_at IS NOT NULL AND v_first.ended_at <= p_check_in THEN
      RAISE EXCEPTION 'The sign-in must be before the sign-out (%)', to_char(v_first.ended_at AT TIME ZONE v_tz, 'HH24:MI');
    END IF;

    UPDATE attendance_sessions SET started_at = p_check_in,
      ended_at = CASE WHEN v_n = 1 THEN coalesce(p_check_out, ended_at) ELSE ended_at END,
      needs_review = false, review_decision = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
    WHERE id = v_first.id;
    IF p_check_out IS NOT NULL AND v_n > 1 THEN
      UPDATE attendance_sessions SET ended_at = p_check_out,
        needs_review = false, review_decision = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
      WHERE id = v_last.id;
    END IF;
    PERFORM public.att_refresh_day(r.id);
  ELSE
    UPDATE attendance_records SET check_in_time = p_check_in, check_out_time = p_check_out WHERE id = r.id;
  END IF;

  SELECT trim(first_name || ' ' || last_name) INTO v_me FROM users_profile WHERE id = auth.uid();
  UPDATE attendance_records SET
    status = coalesce(p_status, status),
    notes  = concat_ws(' · ', notes, 'Corrected by ' || coalesce(v_me, 'HR') || ' on '
                       || to_char(now() AT TIME ZONE v_tz, 'DD Mon HH24:MI') || ': ' || trim(p_reason))
  WHERE id = r.id
  RETURNING * INTO r;

  INSERT INTO notifications (user_id, title, message, type, is_read)
  VALUES (r.user_id, 'Your attendance was corrected',
          'HR corrected ' || to_char(r.date, 'Dy DD Mon') || ': ' || to_char(r.check_in_time AT TIME ZONE v_tz, 'HH24:MI')
            || coalesce(' – ' || to_char(r.check_out_time AT TIME ZONE v_tz, 'HH24:MI'), '')
            || coalesce(', ' || r.work_hours || ' h', '') || '. Reason: ' || trim(p_reason),
          'attendance', false);
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.attendance_correct_day(uuid, timestamptz, timestamptz, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_correct_day(uuid, timestamptz, timestamptz, text, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
