-- 090: Away plans (replaces OOO requests) — step 3 of the attendance redesign
--
-- An away plan says where someone will be instead of the office: field work or
-- an event, travel, training, an emergency. It lives in the existing
-- ooo_requests table so payroll, attendance pages and the dashboard keep
-- working; 'hr_approved' stays the final "approved" status.
--
-- Who approves (decided by the server, stored as approval_tier):
--   hod             1 day, in Kenya, no costs          → HOD only (HR told)
--   hod_hr          more than 1 day, travel, training  → HOD, then HR
--   hod_hr_finance  abroad, or any per diem / costs    → HOD, then HR, then Finance
-- If the HOD is on leave, there is none, it's the HOD's own plan, or the HOD
-- hasn't decided within 2 working days, HR decides the HOD step (and that
-- covers the HR step too).
-- Plans are made before the day; an emergency can be recorded up to 3 days
-- after it started.
-- Team events: a HOD (or HR) creates the event and picks the people; their
-- plans count as approved at once. An event with per diem or abroad waits for
-- Finance only.
-- While on an approved plan, signing in is optional; a Field sign-in is
-- confirmed automatically (no HOD review).
-- Per diem on approved plans flows into the next payroll run (unless Finance
-- marks it as paid separately).
--
-- Run after 089. Safe to run more than once.

-- ─── 1. Columns ──────────────────────────────────────────────────────────────
ALTER TABLE public.ooo_requests
  ADD COLUMN IF NOT EXISTS destination          text,
  ADD COLUMN IF NOT EXISTS abroad               boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS estimated_cost       numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS per_diem_days        numeric(5,1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS per_diem_rate        numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS per_diem_via_payroll boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS per_diem_run_id      uuid REFERENCES public.payroll_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approval_tier        text,
  ADD COLUMN IF NOT EXISTS is_retrospective     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS source               text NOT NULL DEFAULT 'request',
  ADD COLUMN IF NOT EXISTS created_by           uuid,
  ADD COLUMN IF NOT EXISTS finance_reviewer_id  uuid,
  ADD COLUMN IF NOT EXISTS finance_decision     text,
  ADD COLUMN IF NOT EXISTS finance_decision_at  timestamptz,
  ADD COLUMN IF NOT EXISTS finance_comments     text;

ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_status_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_status_check CHECK (status IN (
  'pending', 'hod_approved', 'hod_rejected', 'hr_approved', 'hr_rejected',
  'awaiting_finance', 'finance_rejected', 'cancelled'));
ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_tier_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_tier_check
  CHECK (approval_tier IS NULL OR approval_tier IN ('hod', 'hod_hr', 'hod_hr_finance'));
ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_source_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_source_check CHECK (source IN ('request', 'team_event'));
ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_money_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_money_check
  CHECK (estimated_cost >= 0 AND per_diem_days >= 0 AND per_diem_rate >= 0);

CREATE INDEX IF NOT EXISTS idx_ooo_per_diem_run ON public.ooo_requests(per_diem_run_id);

-- Team events (the old "OOO assignments")
ALTER TABLE public.ooo_assignments
  ADD COLUMN IF NOT EXISTS abroad        boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS per_diem_rate numeric(12,2) NOT NULL DEFAULT 0;

-- Approval now creates no "field assignment" (Field sign-in replaced that)
DROP TRIGGER IF EXISTS trg_ooo_auto_field_assignment ON public.ooo_requests;

-- ─── 2. All changes go through the functions below ──────────────────────────
DROP POLICY IF EXISTS "ooo_insert_own"                     ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_update_own_cancel"              ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_employee_cancel"                ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_update_hod"                     ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_update_admin"                   ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_hod_assignment_creator_update"  ON public.ooo_requests;
DROP POLICY IF EXISTS "ooo_asgn_insert"                    ON public.ooo_assignments;
DROP POLICY IF EXISTS "ooo_asgn_update"                    ON public.ooo_assignments;
REVOKE INSERT, UPDATE, DELETE ON public.ooo_requests FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.ooo_assignments FROM authenticated, anon;

-- Who can read: own, department HOD (incl. secondary role), HR, CEO, Finance
DROP POLICY IF EXISTS "away_select_staff" ON public.ooo_requests;
CREATE POLICY "away_select_staff" ON public.ooo_requests FOR SELECT USING (
  user_id = auth.uid()
  OR public.auth_has_role(ARRAY['hr_admin','super_admin','ceo','finance','auditor'])
  OR (public.auth_has_role(ARRAY['hod']) AND EXISTS (
        SELECT 1 FROM public.users_profile me WHERE me.id = auth.uid() AND me.department_id = ooo_requests.department_id))
);

-- ─── 3. Helpers ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.away_plan_tier(
  p_type text, p_start date, p_end date, p_abroad boolean, p_per_diem numeric, p_cost numeric)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN coalesce(p_abroad, false) OR coalesce(p_per_diem, 0) > 0 OR coalesce(p_cost, 0) > 0 THEN 'hod_hr_finance'
    WHEN p_end > p_start OR p_type IN ('official_travel', 'training') THEN 'hod_hr'
    ELSE 'hod'
  END;
$$;

CREATE OR REPLACE FUNCTION public.finance_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT id FROM users_profile
  WHERE coalesce(is_active, true) AND (role = 'finance' OR secondary_role = 'finance');
$$;

CREATE OR REPLACE FUNCTION public.away_notify(p_users uuid[], p_title text, p_message text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT DISTINCT u, p_title, p_message, 'attendance', false FROM unnest(p_users) u WHERE u IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.away_label(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE p_type WHEN 'official_assignment' THEN 'field work / event' WHEN 'official_travel' THEN 'travel'
                     WHEN 'training' THEN 'training' WHEN 'emergency' THEN 'emergency' ELSE 'away' END;
$$;

-- Which step the signed-in user can decide on this plan now: 'hod', 'hr',
-- 'finance', or NULL. 'hod_by_hr' = HR standing in for an unavailable HOD.
CREATE OR REPLACE FUNCTION public.away_plan_my_step(p_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r   ooo_requests%ROWTYPE;
  me  uuid := auth.uid();
  hr  boolean := public.auth_has_role(ARRAY['hr_admin','super_admin']);
BEGIN
  SELECT * INTO r FROM ooo_requests WHERE id = p_id;
  IF NOT FOUND OR me IS NULL OR r.user_id = me THEN RETURN NULL; END IF;
  IF r.status = 'pending' THEN
    IF me IN (SELECT public.department_hods(r.user_id))
       OR EXISTS (SELECT 1 FROM ooo_assignments a WHERE a.id = r.assignment_id AND a.created_by = me) THEN
      RETURN 'hod';
    END IF;
    IF hr AND (NOT EXISTS (SELECT 1 FROM public.department_hods_available(r.user_id, current_date))
               OR public.att_weekdays_between(r.submitted_at::date, current_date) > 2) THEN
      RETURN 'hod_by_hr';
    END IF;
  ELSIF r.status = 'hod_approved' AND hr THEN
    RETURN 'hr';
  ELSIF r.status = 'awaiting_finance' AND public.auth_has_role(ARRAY['finance','super_admin']) THEN
    RETURN 'finance';
  END IF;
  RETURN NULL;
END;
$$;

-- ─── 4. Submit a plan ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.away_plan_submit(
  p_type              text,
  p_start             date,
  p_end               date,
  p_destination       text,
  p_reason            text,
  p_abroad            boolean DEFAULT false,
  p_handover          text    DEFAULT NULL,
  p_emergency_contact text    DEFAULT NULL,
  p_per_diem_days     numeric DEFAULT 0,
  p_per_diem_rate     numeric DEFAULT 0,
  p_estimated_cost    numeric DEFAULT 0)
RETURNS public.ooo_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_prof  record;
  v_today date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
  v_days  numeric;
  v_tier  text;
  v_row   ooo_requests%ROWTYPE;
  v_to    uuid[];
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT employee_id, first_name, last_name, department_id, is_active INTO v_prof FROM users_profile WHERE id = v_uid;
  IF NOT FOUND OR NOT coalesce(v_prof.is_active, true) THEN RAISE EXCEPTION 'Your staff profile is not active'; END IF;

  IF p_type NOT IN ('official_assignment', 'official_travel', 'training', 'emergency', 'other') THEN
    RAISE EXCEPTION 'Choose what kind of plan this is';
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end < p_start THEN RAISE EXCEPTION 'The end date must be on or after the start date'; END IF;
  IF p_end - p_start > 90 THEN RAISE EXCEPTION 'A plan can be at most 90 days. For longer, speak to HR.'; END IF;
  IF p_type = 'emergency' THEN
    IF p_start < v_today - 3 THEN RAISE EXCEPTION 'Emergencies must be recorded within 3 days. Speak to HR.'; END IF;
  ELSIF p_start < v_today THEN
    RAISE EXCEPTION 'Plans are made before the day. If it was an emergency, choose Emergency (within 3 days).';
  END IF;
  IF length(coalesce(trim(p_destination), '')) < 2 THEN RAISE EXCEPTION 'Say where you will be'; END IF;
  IF length(coalesce(trim(p_reason), '')) < 5 THEN RAISE EXCEPTION 'Say briefly what it is for'; END IF;

  v_days := p_end - p_start + 1;
  IF coalesce(p_per_diem_days, 0) < 0 OR coalesce(p_per_diem_rate, 0) < 0 OR coalesce(p_estimated_cost, 0) < 0 THEN
    RAISE EXCEPTION 'Amounts cannot be negative';
  END IF;
  IF coalesce(p_per_diem_days, 0) > v_days THEN RAISE EXCEPTION 'Per diem days cannot be more than the % day(s) of the plan', v_days; END IF;
  IF (coalesce(p_per_diem_days, 0) > 0) <> (coalesce(p_per_diem_rate, 0) > 0) THEN
    RAISE EXCEPTION 'For per diem give both the number of days and the rate per day';
  END IF;

  IF EXISTS (SELECT 1 FROM ooo_requests o WHERE o.user_id = v_uid
               AND o.status IN ('pending','hod_approved','awaiting_finance','hr_approved')
               AND o.start_date <= p_end AND o.end_date >= p_start) THEN
    RAISE EXCEPTION 'You already have an away plan for some of these days';
  END IF;
  IF EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = v_uid AND l.status = 'approved'
               AND l.start_date <= p_end AND l.end_date >= p_start) THEN
    RAISE EXCEPTION 'You are on approved leave for some of these days';
  END IF;

  v_tier := public.away_plan_tier(p_type, p_start, p_end, p_abroad,
                                  coalesce(p_per_diem_days, 0) * coalesce(p_per_diem_rate, 0), p_estimated_cost);

  INSERT INTO ooo_requests (
    user_id, employee_id, department_id, absence_type, start_date, end_date, total_days, is_urgent,
    reason, handover_notes, emergency_contact, status, destination, abroad, estimated_cost,
    per_diem_days, per_diem_rate, approval_tier, is_retrospective, source, created_by
  ) VALUES (
    v_uid, v_prof.employee_id, v_prof.department_id, p_type, p_start, p_end, v_days, p_type = 'emergency',
    trim(p_reason), nullif(trim(p_handover), ''), nullif(trim(p_emergency_contact), ''), 'pending',
    trim(p_destination), coalesce(p_abroad, false), coalesce(p_estimated_cost, 0),
    coalesce(p_per_diem_days, 0), coalesce(p_per_diem_rate, 0), v_tier, p_start < v_today, 'request', v_uid
  ) RETURNING * INTO v_row;

  -- Tell whoever decides the first step: the HOD(s) at work, else HR
  SELECT array_agg(h) INTO v_to FROM public.department_hods_available(v_uid, v_today) h;
  IF v_to IS NULL THEN SELECT array_agg(h) INTO v_to FROM public.hr_admin_ids() h WHERE h <> v_uid; END IF;
  PERFORM public.away_notify(v_to, 'Away plan to approve',
    trim(v_prof.first_name || ' ' || v_prof.last_name) || ': ' || public.away_label(p_type) || ' — ' || trim(p_destination)
      || ', ' || to_char(p_start, 'Dy DD Mon') || CASE WHEN p_end > p_start THEN ' to ' || to_char(p_end, 'Dy DD Mon') ELSE '' END
      || '. Open Away Approvals.');
  RETURN v_row;
END;
$$;

-- ─── 5. Decide a step ────────────────────────────────────────────────────────
-- Finance may correct the per diem days/rate and choose whether it is paid
-- through payroll (default) or separately.
CREATE OR REPLACE FUNCTION public.away_plan_decide(
  p_id            uuid,
  p_approve       boolean,
  p_comments      text    DEFAULT NULL,
  p_per_diem_days numeric DEFAULT NULL,
  p_per_diem_rate numeric DEFAULT NULL,
  p_via_payroll   boolean DEFAULT NULL)
RETURNS public.ooo_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r       ooo_requests%ROWTYPE;
  v_step  text;
  v_tier  text;
  v_next  text;
  v_me    uuid := auth.uid();
  v_name  text;
  v_what  text;
BEGIN
  SELECT * INTO r FROM ooo_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Away plan not found'; END IF;
  IF r.user_id = v_me THEN RAISE EXCEPTION 'You cannot approve your own plan'; END IF;
  v_step := public.away_plan_my_step(p_id);
  IF v_step IS NULL THEN
    RAISE EXCEPTION '%', CASE r.status
      WHEN 'pending'          THEN 'This plan is waiting for the HOD. HR can step in if the HOD is away or after 2 working days.'
      WHEN 'hod_approved'     THEN 'This plan is waiting for HR'
      WHEN 'awaiting_finance' THEN 'This plan is waiting for Finance'
      ELSE 'This plan is not waiting for a decision' END;
  END IF;
  IF NOT p_approve AND length(coalesce(trim(p_comments), '')) < 3 THEN RAISE EXCEPTION 'Give a reason for declining'; END IF;

  v_tier := coalesce(r.approval_tier, 'hod_hr');   -- plans from before 090: HOD then HR
  SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = r.user_id;
  v_what := public.away_label(r.absence_type) || ' — ' || coalesce(r.destination, '') || ', ' || to_char(r.start_date, 'Dy DD Mon');

  IF v_step IN ('hod', 'hod_by_hr') THEN
    IF NOT p_approve THEN
      v_next := 'hod_rejected';
    ELSIF v_tier = 'hod' THEN
      v_next := 'hr_approved';
    ELSIF v_step = 'hod_by_hr' THEN      -- HR standing in covers the HR step too
      v_next := CASE WHEN v_tier = 'hod_hr_finance' THEN 'awaiting_finance' ELSE 'hr_approved' END;
    ELSE
      v_next := 'hod_approved';
    END IF;
    UPDATE ooo_requests SET status = v_next, hod_id = v_me,
      hod_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      hod_decision_at = now(), hod_comments = nullif(trim(p_comments), ''),
      hr_reviewer_id = CASE WHEN v_step = 'hod_by_hr' AND p_approve AND v_tier <> 'hod' THEN v_me ELSE hr_reviewer_id END,
      hr_decision    = CASE WHEN v_step = 'hod_by_hr' AND p_approve AND v_tier <> 'hod' THEN 'approved' ELSE hr_decision END,
      hr_decision_at = CASE WHEN v_step = 'hod_by_hr' AND p_approve AND v_tier <> 'hod' THEN now() ELSE hr_decision_at END
    WHERE id = p_id;
  ELSIF v_step = 'hr' THEN
    v_next := CASE WHEN NOT p_approve THEN 'hr_rejected'
                   WHEN v_tier = 'hod_hr_finance' THEN 'awaiting_finance' ELSE 'hr_approved' END;
    UPDATE ooo_requests SET status = v_next, hr_reviewer_id = v_me,
      hr_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      hr_decision_at = now(), hr_comments = nullif(trim(p_comments), '')
    WHERE id = p_id;
  ELSE  -- finance
    IF p_per_diem_days IS NOT NULL OR p_per_diem_rate IS NOT NULL THEN
      IF coalesce(p_per_diem_days, r.per_diem_days) > r.end_date - r.start_date + 1 THEN
        RAISE EXCEPTION 'Per diem days cannot be more than the % day(s) of the plan', r.end_date - r.start_date + 1;
      END IF;
      IF coalesce(p_per_diem_days, r.per_diem_days) < 0 OR coalesce(p_per_diem_rate, r.per_diem_rate) < 0 THEN
        RAISE EXCEPTION 'Amounts cannot be negative';
      END IF;
    END IF;
    v_next := CASE WHEN p_approve THEN 'hr_approved' ELSE 'finance_rejected' END;
    UPDATE ooo_requests SET status = v_next, finance_reviewer_id = v_me,
      finance_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      finance_decision_at = now(), finance_comments = nullif(trim(p_comments), ''),
      per_diem_days = coalesce(p_per_diem_days, per_diem_days),
      per_diem_rate = coalesce(p_per_diem_rate, per_diem_rate),
      per_diem_via_payroll = coalesce(p_via_payroll, per_diem_via_payroll)
    WHERE id = p_id;
  END IF;

  -- Tell the employee, and whoever is next
  PERFORM public.away_notify(ARRAY[r.user_id],
    CASE WHEN v_next = 'hr_approved' THEN 'Away plan approved'
         WHEN v_next LIKE '%rejected' THEN 'Away plan declined'
         ELSE 'Away plan: step approved' END,
    'Your ' || v_what || CASE
      WHEN v_next = 'hr_approved' THEN ' is approved.'
      WHEN v_next LIKE '%rejected' THEN ' was declined: ' || trim(p_comments)
      WHEN v_next = 'hod_approved' THEN ' was approved by your HOD and is now with HR.'
      ELSE ' is now with Finance.' END);
  IF v_next = 'hod_approved' THEN
    PERFORM public.away_notify(ARRAY(SELECT public.hr_admin_ids()), 'Away plan to approve (HR)',
      v_name || ': ' || v_what || '. Approved by the HOD — open Away Approvals.');
  ELSIF v_next = 'awaiting_finance' THEN
    PERFORM public.away_notify(ARRAY(SELECT public.finance_ids()), 'Away plan to approve (Finance)',
      v_name || ': ' || v_what || '. Has per diem or costs — open Away Approvals.');
  ELSIF v_next = 'hr_approved' AND v_tier = 'hod' THEN
    PERFORM public.away_notify(ARRAY(SELECT h FROM public.hr_admin_ids() h WHERE h <> v_me), 'Away plan approved by HOD',
      v_name || ': ' || v_what || '. For your information.');
  END IF;

  SELECT * INTO r FROM ooo_requests WHERE id = p_id;
  RETURN r;
END;
$$;

-- ─── 6. Cancel your own plan (before it starts, or while still pending) ─────
CREATE OR REPLACE FUNCTION public.away_plan_cancel(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE r ooo_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM ooo_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.user_id <> auth.uid() THEN RAISE EXCEPTION 'Away plan not found'; END IF;
  IF r.status NOT IN ('pending', 'hod_approved', 'awaiting_finance', 'hr_approved') THEN
    RAISE EXCEPTION 'This plan is already closed';
  END IF;
  IF r.status = 'hr_approved' AND r.start_date <= (now() AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'This plan has started. Ask HR to change it.';
  END IF;
  IF r.source = 'team_event' THEN RAISE EXCEPTION 'You were put on this by your HOD. Ask them to take you off.'; END IF;
  IF r.per_diem_run_id IS NOT NULL THEN RAISE EXCEPTION 'Its per diem is already in a payroll run. Ask HR.'; END IF;
  UPDATE ooo_requests SET status = 'cancelled' WHERE id = p_id;
END;
$$;

-- ─── 7. Plans waiting for me ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.away_plans_to_decide()
RETURNS TABLE (
  id uuid, user_id uuid, employee_name text, employee_no text, department text,
  absence_type text, destination text, abroad boolean, start_date date, end_date date, total_days numeric,
  reason text, handover_notes text, emergency_contact text, per_diem_days numeric, per_diem_rate numeric,
  estimated_cost numeric, per_diem_via_payroll boolean, approval_tier text, status text,
  is_retrospective boolean, source text, submitted_at timestamptz, hod_comments text, hr_comments text,
  my_step text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.user_id, trim(p.first_name || ' ' || p.last_name), p.employee_id, d.name,
         o.absence_type, o.destination, o.abroad, o.start_date, o.end_date, o.total_days,
         o.reason, o.handover_notes, o.emergency_contact, o.per_diem_days, o.per_diem_rate,
         o.estimated_cost, o.per_diem_via_payroll, coalesce(o.approval_tier, 'hod_hr'), o.status,
         o.is_retrospective, o.source, o.submitted_at, o.hod_comments, o.hr_comments,
         public.away_plan_my_step(o.id)
  FROM ooo_requests o
  JOIN users_profile p ON p.id = o.user_id
  LEFT JOIN departments d ON d.id = p.department_id
  WHERE o.status IN ('pending', 'hod_approved', 'awaiting_finance')
    AND public.away_plan_my_step(o.id) IS NOT NULL
  ORDER BY o.start_date, o.submitted_at;
$$;

-- ─── 8. Team events ──────────────────────────────────────────────────────────
-- A HOD can put people from their department on an event; HR anyone.
CREATE OR REPLACE FUNCTION public.away_event_save(
  p_event_id      uuid,      -- NULL to create
  p_title         text,
  p_type          text,
  p_start         date,
  p_end           date,
  p_location      text,
  p_description   text    DEFAULT NULL,
  p_abroad        boolean DEFAULT false,
  p_per_diem_rate numeric DEFAULT 0,
  p_people        uuid[]  DEFAULT '{}')
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_me    uuid := auth.uid();
  v_hr    boolean := public.auth_has_role(ARRAY['hr_admin','super_admin']);
  v_dept  uuid;
  v_ev    ooo_assignments%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
  v_days  numeric;
  v_tier  text;
  v_bad   text;
  u       uuid;
  v_prof  record;
BEGIN
  IF NOT (v_hr OR public.auth_has_role(ARRAY['hod'])) THEN RAISE EXCEPTION 'Only a HOD or HR can set up team events'; END IF;
  SELECT department_id INTO v_dept FROM users_profile WHERE id = v_me;
  IF p_type NOT IN ('official_assignment', 'official_travel', 'training', 'other') THEN RAISE EXCEPTION 'Choose the kind of event'; END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end < p_start THEN RAISE EXCEPTION 'The end date must be on or after the start date'; END IF;
  IF length(coalesce(trim(p_title), '')) < 3 THEN RAISE EXCEPTION 'Give the event a name'; END IF;
  IF length(coalesce(trim(p_location), '')) < 2 THEN RAISE EXCEPTION 'Say where the event is'; END IF;
  IF coalesce(p_per_diem_rate, 0) < 0 THEN RAISE EXCEPTION 'Amounts cannot be negative'; END IF;
  p_people := coalesce(p_people, '{}');

  IF NOT v_hr THEN
    SELECT string_agg(trim(first_name || ' ' || last_name), ', ') INTO v_bad
    FROM users_profile WHERE id = ANY(p_people) AND department_id IS DISTINCT FROM v_dept;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'You can only add people from your department (not: %). Ask HR.', v_bad; END IF;
  END IF;

  IF p_event_id IS NULL THEN
    IF p_start < v_today THEN RAISE EXCEPTION 'The event cannot start in the past'; END IF;
    INSERT INTO ooo_assignments (title, description, assignment_type, start_date, end_date, location, created_by, status, abroad, per_diem_rate)
    VALUES (trim(p_title), nullif(trim(p_description), ''), p_type, p_start, p_end, trim(p_location), v_me, 'open',
            coalesce(p_abroad, false), coalesce(p_per_diem_rate, 0))
    RETURNING * INTO v_ev;
  ELSE
    SELECT * INTO v_ev FROM ooo_assignments WHERE id = p_event_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Event not found'; END IF;
    IF v_ev.created_by <> v_me AND NOT v_hr THEN RAISE EXCEPTION 'Only whoever set up the event, or HR, can change it'; END IF;
    IF v_ev.status = 'cancelled' THEN RAISE EXCEPTION 'This event was cancelled'; END IF;
    IF (v_ev.start_date, v_ev.end_date, v_ev.abroad, v_ev.per_diem_rate) IS DISTINCT FROM (p_start, p_end, coalesce(p_abroad, false), coalesce(p_per_diem_rate, 0))
       AND EXISTS (SELECT 1 FROM ooo_requests WHERE assignment_id = v_ev.id AND per_diem_run_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Per diem for this event is already in a payroll run; dates and per diem can no longer change';
    END IF;
    UPDATE ooo_assignments SET title = trim(p_title), description = nullif(trim(p_description), ''), assignment_type = p_type,
      start_date = p_start, end_date = p_end, location = trim(p_location), abroad = coalesce(p_abroad, false),
      per_diem_rate = coalesce(p_per_diem_rate, 0)
    WHERE id = v_ev.id RETURNING * INTO v_ev;
    -- people taken off
    UPDATE ooo_requests SET status = 'cancelled'
    WHERE assignment_id = v_ev.id AND source = 'team_event' AND status <> 'cancelled' AND NOT (user_id = ANY(p_people))
      AND per_diem_run_id IS NULL;
    -- people kept: follow the event's new details
    v_days := p_end - p_start + 1;
    v_tier := public.away_plan_tier(p_type, p_start, p_end, p_abroad, coalesce(p_per_diem_rate, 0), 0);
    UPDATE ooo_requests SET absence_type = p_type, start_date = p_start, end_date = p_end, total_days = v_days,
      destination = trim(p_location), abroad = coalesce(p_abroad, false),
      per_diem_days = CASE WHEN coalesce(p_per_diem_rate, 0) > 0 THEN v_days ELSE 0 END,
      per_diem_rate = coalesce(p_per_diem_rate, 0), approval_tier = v_tier,
      status = CASE WHEN status = 'hr_approved' AND v_tier = 'hod_hr_finance' AND finance_decision IS NULL THEN 'awaiting_finance'
                    WHEN status = 'awaiting_finance' AND v_tier <> 'hod_hr_finance' THEN 'hr_approved' ELSE status END
    WHERE assignment_id = v_ev.id AND source = 'team_event' AND status <> 'cancelled' AND per_diem_run_id IS NULL;
  END IF;

  -- people added
  v_days := v_ev.end_date - v_ev.start_date + 1;
  v_tier := public.away_plan_tier(v_ev.assignment_type, v_ev.start_date, v_ev.end_date, v_ev.abroad, v_ev.per_diem_rate, 0);
  FOREACH u IN ARRAY p_people LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM ooo_requests WHERE assignment_id = v_ev.id AND user_id = u AND status <> 'cancelled');
    IF u = v_me THEN RAISE EXCEPTION 'Add yourself with your own away plan, so someone else approves it'; END IF;
    SELECT employee_id, first_name, last_name, department_id, is_active INTO v_prof FROM users_profile WHERE id = u;
    IF NOT FOUND OR NOT coalesce(v_prof.is_active, true) THEN RAISE EXCEPTION 'One of the people chosen is not an active employee'; END IF;
    IF EXISTS (SELECT 1 FROM ooo_requests o WHERE o.user_id = u AND o.status IN ('pending','hod_approved','awaiting_finance','hr_approved')
                 AND o.start_date <= v_ev.end_date AND o.end_date >= v_ev.start_date) THEN
      RAISE EXCEPTION '% % already has an away plan on those days', v_prof.first_name, v_prof.last_name;
    END IF;
    IF EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = u AND l.status = 'approved'
                 AND l.start_date <= v_ev.end_date AND l.end_date >= v_ev.start_date) THEN
      RAISE EXCEPTION '% % is on approved leave on those days', v_prof.first_name, v_prof.last_name;
    END IF;
    INSERT INTO ooo_requests (
      user_id, employee_id, department_id, assignment_id, absence_type, start_date, end_date, total_days,
      reason, status, destination, abroad, per_diem_days, per_diem_rate, approval_tier, source, created_by,
      hod_id, hod_decision, hod_decision_at, hod_comments)
    VALUES (
      u, v_prof.employee_id, v_prof.department_id, v_ev.id, v_ev.assignment_type, v_ev.start_date, v_ev.end_date, v_days,
      v_ev.title, CASE WHEN v_tier = 'hod_hr_finance' THEN 'awaiting_finance' ELSE 'hr_approved' END,
      v_ev.location, v_ev.abroad, CASE WHEN v_ev.per_diem_rate > 0 THEN v_days ELSE 0 END, v_ev.per_diem_rate,
      v_tier, 'team_event', v_me, v_me, 'approved', now(), 'Team event');
    PERFORM public.away_notify(ARRAY[u], 'You are on a team event',
      v_ev.title || ' — ' || v_ev.location || ', ' || to_char(v_ev.start_date, 'Dy DD Mon')
        || CASE WHEN v_ev.end_date > v_ev.start_date THEN ' to ' || to_char(v_ev.end_date, 'Dy DD Mon') ELSE '' END
        || '. It is on your away plans; no need to sign in at the office.');
  END LOOP;

  IF v_tier = 'hod_hr_finance' AND EXISTS (SELECT 1 FROM ooo_requests WHERE assignment_id = v_ev.id AND status = 'awaiting_finance') THEN
    PERFORM public.away_notify(ARRAY(SELECT public.finance_ids()), 'Team event per diem to approve',
      v_ev.title || ' (' || to_char(v_ev.start_date, 'DD Mon') || '): open Away Approvals.');
  END IF;
  RETURN v_ev.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.away_event_cancel(p_event_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_ev ooo_assignments%ROWTYPE;
BEGIN
  SELECT * INTO v_ev FROM ooo_assignments WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Event not found'; END IF;
  IF v_ev.created_by <> auth.uid() AND NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN
    RAISE EXCEPTION 'Only whoever set up the event, or HR, can cancel it';
  END IF;
  IF EXISTS (SELECT 1 FROM ooo_requests WHERE assignment_id = p_event_id AND per_diem_run_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Per diem for this event is already in a payroll run. Ask HR.';
  END IF;
  PERFORM public.away_notify(ARRAY(SELECT user_id FROM ooo_requests WHERE assignment_id = p_event_id AND status <> 'cancelled'),
    'Team event cancelled', v_ev.title || ' (' || to_char(v_ev.start_date, 'Dy DD Mon') || ') was cancelled.');
  UPDATE ooo_requests SET status = 'cancelled' WHERE assignment_id = p_event_id AND status <> 'cancelled';
  UPDATE ooo_assignments SET status = 'cancelled' WHERE id = p_event_id;
END;
$$;

-- ─── 9. Per diem → payroll ───────────────────────────────────────────────────
-- Claims approved per diem (paid through payroll, not yet in a run, plan
-- ended by the end of the run's month) for the run, and returns the totals.
-- Re-running releases and re-claims, so recompute is safe.
CREATE OR REPLACE FUNCTION public.claim_payroll_per_diem(p_run_id uuid)
RETURNS TABLE (user_id uuid, days numeric, amount numeric, plans integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run payroll_runs%ROWTYPE;
  v_end date;
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN
    RAISE EXCEPTION 'Only HR admin or super admin can compute payroll';
  END IF;
  SELECT * INTO v_run FROM payroll_runs WHERE id = p_run_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF v_run.status <> 'draft' THEN
    RETURN QUERY SELECT o.user_id, sum(o.per_diem_days), round(sum(o.per_diem_days * o.per_diem_rate), 2), count(*)::int
      FROM ooo_requests o WHERE o.per_diem_run_id = p_run_id GROUP BY o.user_id;
    RETURN;
  END IF;
  v_end := (make_date(v_run.pay_period_year, v_run.pay_period_month, 1) + interval '1 month - 1 day')::date;

  UPDATE ooo_requests SET per_diem_run_id = NULL WHERE per_diem_run_id = p_run_id;
  UPDATE ooo_requests o SET per_diem_run_id = p_run_id
  FROM users_profile p
  WHERE p.id = o.user_id AND p.is_active AND p.payroll_active
    AND o.status = 'hr_approved' AND o.per_diem_via_payroll AND o.per_diem_days > 0 AND o.per_diem_rate > 0
    AND o.per_diem_run_id IS NULL AND o.end_date <= v_end
    AND NOT EXISTS (SELECT 1 FROM payroll_run_exclusions x WHERE x.run_id = p_run_id AND x.user_id = o.user_id);

  RETURN QUERY SELECT o.user_id, sum(o.per_diem_days), round(sum(o.per_diem_days * o.per_diem_rate), 2), count(*)::int
    FROM ooo_requests o WHERE o.per_diem_run_id = p_run_id GROUP BY o.user_id;
END;
$$;

-- Someone taken off a run: their per diem waits for the next run
CREATE OR REPLACE FUNCTION public.away_release_per_diem_on_exclusion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE ooo_requests SET per_diem_run_id = NULL WHERE per_diem_run_id = NEW.run_id AND user_id = NEW.user_id;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS away_release_per_diem ON public.payroll_run_exclusions;
CREATE TRIGGER away_release_per_diem AFTER INSERT ON public.payroll_run_exclusions
  FOR EACH ROW EXECUTE FUNCTION public.away_release_per_diem_on_exclusion();
REVOKE ALL ON FUNCTION public.away_release_per_diem_on_exclusion() FROM PUBLIC, anon, authenticated;

-- ─── 9b. Sign-in during an away plan (replaces 088's attendance_sign_in) ────
-- Same as 088, except: on an approved away plan a Field sign-in needs no HOD
-- confirmation (the place defaults to the plan's destination) and is never late.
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

-- ─── 10. Grants ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.finance_ids() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.away_notify(uuid[], text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.away_plan_my_step(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plan_submit(text, date, date, text, text, boolean, text, text, numeric, numeric, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plan_decide(uuid, boolean, text, numeric, numeric, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plan_cancel(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plans_to_decide() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_event_save(uuid, text, text, date, date, text, text, boolean, numeric, uuid[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_event_cancel(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.claim_payroll_per_diem(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.away_plan_my_step(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plan_submit(text, date, date, text, text, boolean, text, text, numeric, numeric, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plan_decide(uuid, boolean, text, numeric, numeric, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plan_cancel(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plans_to_decide() TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_event_save(uuid, text, text, date, date, text, text, boolean, numeric, uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_event_cancel(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_payroll_per_diem(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
