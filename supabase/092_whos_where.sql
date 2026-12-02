-- 092: "Who's where" — step 4 of the attendance redesign
--
-- One row per active staff member for a day: where they are and why.
--   office / field / remote   signed in now (from today's open session)
--   signed_out                was in today and has signed out
--   away                      on an approved away plan
--   leave                     on approved leave
--   day_off                   weekend, public holiday or rota day off
--   not_tracked               does not clock in (payroll: "Clocks in" unticked)
--   not_in                    none of the above (yet)
-- For a future date it shows plans and leave, so HODs can plan match days.
-- HR, super admin, CEO and auditors see everyone; HODs their department.
--
-- Run after 091 (uses 084's is_public_holiday and 088's sessions).
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.whos_where(p_date date DEFAULT NULL)
RETURNS TABLE (
  user_id        uuid,
  employee_name  text,
  employee_no    text,
  department_id  uuid,
  department     text,
  state          text,
  detail         text,
  since          timestamptz,
  until          timestamptz,
  hours_today    numeric,
  needs_review   boolean,
  plan_note      text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_date    date := coalesce(p_date, (now() AT TIME ZONE 'Africa/Nairobi')::date);
  v_all     boolean := public.auth_has_role(ARRAY['hr_admin','super_admin','ceo','auditor']);
  v_dept    uuid;
  v_holiday boolean := public.is_public_holiday(v_date);
BEGIN
  IF NOT v_all THEN
    IF NOT public.auth_has_role(ARRAY['hod']) THEN
      RAISE EXCEPTION 'Only HR, HODs, the CEO and auditors can see who is where';
    END IF;
    SELECT up.department_id INTO v_dept FROM users_profile up WHERE up.id = auth.uid();
  END IF;

  RETURN QUERY
  WITH staff AS (
    SELECT p.id, trim(p.first_name || ' ' || p.last_name) AS name, p.employee_id::text AS emp_no,
           p.department_id, d.name::text AS dept,
           coalesce((to_jsonb(p) ->> 'attendance_tracked')::boolean, true) AS tracked
    FROM users_profile p
    LEFT JOIN departments d ON d.id = p.department_id
    WHERE coalesce(p.is_active, true)
      AND coalesce(to_jsonb(p) ->> 'employment_type', '') <> 'consultant'
      AND (v_all OR p.department_id = v_dept)
  ),
  sess AS (   -- the day's sessions, latest first
    SELECT s.user_id, s.mode, s.place, s.started_at, s.ended_at, s.needs_review, o.name::text AS office
    FROM attendance_sessions s
    LEFT JOIN office_locations o ON o.id = s.office_id
    WHERE s.date = v_date
  ),
  open_s AS (
    SELECT DISTINCT ON (x.user_id) x.* FROM sess x WHERE x.ended_at IS NULL ORDER BY x.user_id, x.started_at DESC
  ),
  last_s AS (
    SELECT DISTINCT ON (x.user_id) x.* FROM sess x ORDER BY x.user_id, x.started_at DESC
  ),
  day AS (
    SELECT r.user_id, min(r.check_in_time) AS first_in, max(r.check_out_time) AS last_out,
           sum(coalesce(r.work_hours, 0)) AS hrs, bool_or(coalesce(r.needs_review, false)) AS review
    FROM attendance_records r WHERE r.date = v_date GROUP BY r.user_id
  ),
  plan AS (
    SELECT DISTINCT ON (o.user_id) o.user_id, o.status, o.destination, o.absence_type, o.start_date, o.end_date
    FROM ooo_requests o
    WHERE v_date BETWEEN o.start_date AND o.end_date
      AND o.status IN ('hr_approved', 'pending', 'hod_approved', 'awaiting_finance')
    ORDER BY o.user_id, (o.status = 'hr_approved') DESC, o.start_date
  ),
  lv AS (
    SELECT DISTINCT ON (l.user_id) l.user_id, lt.name::text AS leave_type, l.end_date
    FROM leave_requests l
    LEFT JOIN leave_types lt ON lt.id = l.leave_type_id
    WHERE l.status = 'approved' AND v_date BETWEEN l.start_date AND l.end_date
      AND (to_jsonb(l) ->> 'recall_effective_date' IS NULL OR v_date < (to_jsonb(l) ->> 'recall_effective_date')::date)
    ORDER BY l.user_id, l.start_date
  ),
  rota AS (
    SELECT r.user_id, r.is_day_off FROM staff_rota r WHERE r.rota_date = v_date
  )
  SELECT st.id, st.name, st.emp_no, st.department_id, st.dept,
    CASE
      WHEN os.user_id IS NOT NULL THEN os.mode
      WHEN lv.user_id IS NOT NULL THEN 'leave'
      WHEN pl.status = 'hr_approved' THEN 'away'
      WHEN ls.user_id IS NOT NULL OR dy.first_in IS NOT NULL THEN 'signed_out'
      WHEN coalesce(ro.is_day_off, extract(isodow FROM v_date) > 5 OR v_holiday) THEN 'day_off'
      WHEN NOT st.tracked THEN 'not_tracked'
      ELSE 'not_in'
    END,
    CASE
      WHEN os.user_id IS NOT NULL THEN
        CASE os.mode WHEN 'office' THEN coalesce(os.office, 'Office') ELSE coalesce(os.place, CASE os.mode WHEN 'remote' THEN 'Remote' ELSE 'Field' END) END
      WHEN lv.user_id IS NOT NULL THEN coalesce(lv.leave_type, 'Leave') || ' until ' || to_char(lv.end_date, 'Dy DD Mon')
      WHEN pl.status = 'hr_approved' THEN public.away_label(pl.absence_type) || ' — ' || coalesce(pl.destination, '')
                                          || CASE WHEN pl.end_date > v_date THEN ' (until ' || to_char(pl.end_date, 'Dy DD Mon') || ')' ELSE '' END
      WHEN ls.user_id IS NOT NULL THEN
        'Was ' || CASE ls.mode WHEN 'office' THEN 'in the office' WHEN 'remote' THEN 'working remotely' ELSE 'at ' || coalesce(ls.place, 'field work') END
      WHEN dy.first_in IS NOT NULL THEN 'Was in today'
      WHEN coalesce(ro.is_day_off, false) THEN 'Rota day off'
      WHEN v_holiday THEN 'Public holiday'
      WHEN extract(isodow FROM v_date) > 5 THEN 'Weekend'
      ELSE NULL
    END,
    coalesce(os.started_at, dy.first_in),
    CASE WHEN os.user_id IS NULL THEN coalesce(ls.ended_at, dy.last_out) END,
    round(coalesce(dy.hrs, 0), 2),
    coalesce(dy.review, false),
    CASE WHEN pl.status IS NOT NULL AND pl.status <> 'hr_approved'
              THEN 'Away plan waiting for approval: ' || coalesce(pl.destination, '')
         WHEN pl.status = 'hr_approved' AND (os.user_id IS NOT NULL OR ls.user_id IS NOT NULL)
              THEN 'On away plan: ' || coalesce(pl.destination, '')
    END
  FROM staff st
  LEFT JOIN open_s os ON os.user_id = st.id
  LEFT JOIN last_s ls ON ls.user_id = st.id
  LEFT JOIN day dy    ON dy.user_id = st.id
  LEFT JOIN plan pl   ON pl.user_id = st.id
  LEFT JOIN lv        ON lv.user_id = st.id
  LEFT JOIN rota ro   ON ro.user_id = st.id
  ORDER BY st.dept NULLS LAST, st.name;
END;
$$;

REVOKE ALL ON FUNCTION public.whos_where(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.whos_where(date) TO authenticated;

NOTIFY pgrst, 'reload schema';
