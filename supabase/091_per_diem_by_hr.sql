-- 091: Per diem is set by HR, from a rates list HR keeps
--
--   * per_diem_rates: HR's list of activities and their daily rate (Kenya /
--     abroad). Everyone can read it; only HR changes it.
--   * Staff no longer enter per diem on an away plan (only other costs).
--   * HR sets per diem on any open plan: picks an activity (fills the rate)
--     and the days, or a custom rate. On a plan still with the HOD/HR it adds
--     Finance to the approval steps; on an approved plan (e.g. a 1-day plan the
--     HOD approved) the plan stays approved and only the per diem goes to
--     Finance.
--   * Team events: only HR can set the event's per diem.
--   * Finance confirms per diem (and may correct it) before payroll pays it:
--     payroll only takes per diem Finance has approved.
--
-- Run after 090. Safe to run more than once.

-- ─── 1. Rates list ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.per_diem_rates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activity    text NOT NULL,
  abroad      boolean NOT NULL DEFAULT false,
  rate        numeric(12,2) NOT NULL CHECK (rate >= 0),
  notes       text,
  is_active   boolean NOT NULL DEFAULT true,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT per_diem_rates_unique UNIQUE (activity, abroad)
);

CREATE OR REPLACE FUNCTION public.per_diem_rates_stamp()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activity := trim(NEW.activity);
  IF length(NEW.activity) < 2 THEN RAISE EXCEPTION 'Name the activity'; END IF;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS per_diem_rates_stamp ON public.per_diem_rates;
CREATE TRIGGER per_diem_rates_stamp BEFORE INSERT OR UPDATE ON public.per_diem_rates
  FOR EACH ROW EXECUTE FUNCTION public.per_diem_rates_stamp();

ALTER TABLE public.per_diem_rates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS per_diem_rates_read ON public.per_diem_rates;
CREATE POLICY per_diem_rates_read ON public.per_diem_rates FOR SELECT USING (auth.uid() IS NOT NULL);
DROP POLICY IF EXISTS per_diem_rates_hr_write ON public.per_diem_rates;
CREATE POLICY per_diem_rates_hr_write ON public.per_diem_rates FOR ALL
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin']))
  WITH CHECK (public.auth_has_role(ARRAY['hr_admin','super_admin']));
REVOKE ALL ON public.per_diem_rates FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.per_diem_rates TO authenticated;

-- ─── 2. Per diem on plans ───────────────────────────────────────────────────
ALTER TABLE public.ooo_requests
  ADD COLUMN IF NOT EXISTS per_diem_status   text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS per_diem_rate_id  uuid REFERENCES public.per_diem_rates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS per_diem_activity text,
  ADD COLUMN IF NOT EXISTS per_diem_set_by   uuid,
  ADD COLUMN IF NOT EXISTS per_diem_set_at   timestamptz;
ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_per_diem_status_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_per_diem_status_check
  CHECK (per_diem_status IN ('none', 'awaiting_finance', 'approved', 'rejected'));

-- Plans from 090: approved ones with per diem went through Finance already
UPDATE public.ooo_requests SET per_diem_status = CASE
    WHEN status = 'hr_approved' THEN 'approved'
    WHEN status IN ('pending', 'hod_approved', 'awaiting_finance') THEN 'awaiting_finance'
    ELSE 'rejected' END
WHERE per_diem_status = 'none' AND per_diem_days * per_diem_rate > 0;

-- Keeps per_diem_status in step with the amount: no amount → none; a new or
-- changed amount → Finance must confirm it (unless the same update decides it).
CREATE OR REPLACE FUNCTION public.away_per_diem_status_sync()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF coalesce(NEW.per_diem_days, 0) * coalesce(NEW.per_diem_rate, 0) = 0 THEN
    NEW.per_diem_status := 'none';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.per_diem_status = 'none' THEN NEW.per_diem_status := 'awaiting_finance'; END IF;
  ELSIF (NEW.per_diem_days, NEW.per_diem_rate) IS DISTINCT FROM (OLD.per_diem_days, OLD.per_diem_rate)
        AND NEW.per_diem_status IS NOT DISTINCT FROM OLD.per_diem_status THEN
    NEW.per_diem_status := 'awaiting_finance';
  ELSIF NEW.per_diem_status = 'none' THEN
    NEW.per_diem_status := 'awaiting_finance';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS away_per_diem_status_sync ON public.ooo_requests;
CREATE TRIGGER away_per_diem_status_sync BEFORE INSERT OR UPDATE ON public.ooo_requests
  FOR EACH ROW EXECUTE FUNCTION public.away_per_diem_status_sync();

-- Team events: only HR sets the event's per diem
CREATE OR REPLACE FUNCTION public.away_event_per_diem_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF coalesce(NEW.per_diem_rate, 0) IS DISTINCT FROM coalesce(CASE WHEN TG_OP = 'UPDATE' THEN OLD.per_diem_rate END, 0)
     AND NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN
    RAISE EXCEPTION 'Per diem is set by HR. Save the event without it and ask HR.';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS away_event_per_diem_guard ON public.ooo_assignments;
CREATE TRIGGER away_event_per_diem_guard BEFORE INSERT OR UPDATE ON public.ooo_assignments
  FOR EACH ROW EXECUTE FUNCTION public.away_event_per_diem_guard();

-- ─── 3. Staff submit without per diem (replaces 090's version) ──────────────
DROP FUNCTION IF EXISTS public.away_plan_submit(text, date, date, text, text, boolean, text, text, numeric, numeric, numeric);

CREATE OR REPLACE FUNCTION public.away_plan_submit(
  p_type              text,
  p_start             date,
  p_end               date,
  p_destination       text,
  p_reason            text,
  p_abroad            boolean DEFAULT false,
  p_handover          text    DEFAULT NULL,
  p_emergency_contact text    DEFAULT NULL,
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
  IF coalesce(p_estimated_cost, 0) < 0 THEN RAISE EXCEPTION 'Amounts cannot be negative'; END IF;

  IF EXISTS (SELECT 1 FROM ooo_requests o WHERE o.user_id = v_uid
               AND o.status IN ('pending','hod_approved','awaiting_finance','hr_approved')
               AND o.start_date <= p_end AND o.end_date >= p_start) THEN
    RAISE EXCEPTION 'You already have an away plan for some of these days';
  END IF;
  IF EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = v_uid AND l.status = 'approved'
               AND l.start_date <= p_end AND l.end_date >= p_start) THEN
    RAISE EXCEPTION 'You are on approved leave for some of these days';
  END IF;

  INSERT INTO ooo_requests (
    user_id, employee_id, department_id, absence_type, start_date, end_date, total_days, is_urgent,
    reason, handover_notes, emergency_contact, status, destination, abroad, estimated_cost,
    approval_tier, is_retrospective, source, created_by
  ) VALUES (
    v_uid, v_prof.employee_id, v_prof.department_id, p_type, p_start, p_end, p_end - p_start + 1, p_type = 'emergency',
    trim(p_reason), nullif(trim(p_handover), ''), nullif(trim(p_emergency_contact), ''), 'pending',
    trim(p_destination), coalesce(p_abroad, false), coalesce(p_estimated_cost, 0),
    public.away_plan_tier(p_type, p_start, p_end, p_abroad, 0, p_estimated_cost), p_start < v_today, 'request', v_uid
  ) RETURNING * INTO v_row;

  SELECT array_agg(h) INTO v_to FROM public.department_hods_available(v_uid, v_today) h;
  IF v_to IS NULL THEN SELECT array_agg(h) INTO v_to FROM public.hr_admin_ids() h WHERE h <> v_uid; END IF;
  PERFORM public.away_notify(v_to, 'Away plan to approve',
    trim(v_prof.first_name || ' ' || v_prof.last_name) || ': ' || public.away_label(p_type) || ' — ' || trim(p_destination)
      || ', ' || to_char(p_start, 'Dy DD Mon') || CASE WHEN p_end > p_start THEN ' to ' || to_char(p_end, 'Dy DD Mon') ELSE '' END
      || '. Open Away Approvals.');
  RETURN v_row;
END;
$$;

-- ─── 4. HR sets per diem ────────────────────────────────────────────────────
-- p_rate_id: an activity from the rates list (its rate is used unless p_rate
-- is given). Without p_rate_id, p_rate is a custom rate. Days 0 removes it.
CREATE OR REPLACE FUNCTION public.away_plan_set_per_diem(
  p_id      uuid,
  p_rate_id uuid,
  p_days    numeric,
  p_rate    numeric DEFAULT NULL)
RETURNS public.ooo_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r        ooo_requests%ROWTYPE;
  v_rr     per_diem_rates%ROWTYPE;
  v_rate   numeric;
  v_days   numeric := coalesce(p_days, 0);
  v_amount numeric;
  v_tier   text;
  v_status text;
  v_name   text;
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN RAISE EXCEPTION 'Only HR sets per diem'; END IF;
  SELECT * INTO r FROM ooo_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Away plan not found'; END IF;
  IF r.user_id = auth.uid() THEN RAISE EXCEPTION 'Another HR person must set your own per diem'; END IF;
  IF r.status NOT IN ('pending', 'hod_approved', 'awaiting_finance', 'hr_approved') THEN
    RAISE EXCEPTION 'This plan is closed (declined or cancelled)';
  END IF;
  IF r.per_diem_run_id IS NOT NULL THEN RAISE EXCEPTION 'Its per diem is already in a payroll run'; END IF;

  IF p_rate_id IS NOT NULL THEN
    SELECT * INTO v_rr FROM per_diem_rates WHERE id = p_rate_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Per diem activity not found'; END IF;
    IF NOT v_rr.is_active THEN RAISE EXCEPTION '"%" is no longer in use on the rates list', v_rr.activity; END IF;
    v_rate := coalesce(p_rate, v_rr.rate);
  ELSE
    v_rate := coalesce(p_rate, 0);
  END IF;
  IF v_days < 0 OR v_rate < 0 THEN RAISE EXCEPTION 'Amounts cannot be negative'; END IF;
  IF v_days > r.end_date - r.start_date + 1 THEN
    RAISE EXCEPTION 'Per diem days cannot be more than the % day(s) of the plan', r.end_date - r.start_date + 1;
  END IF;
  v_amount := v_days * v_rate;
  IF v_amount = 0 THEN v_days := 0; v_rate := 0; END IF;

  -- Still in the HOD/HR steps: per diem adds Finance (or takes it away)
  v_status := r.status;
  v_tier := coalesce(r.approval_tier, 'hod_hr');
  IF r.status IN ('pending', 'hod_approved') THEN
    v_tier := public.away_plan_tier(r.absence_type, r.start_date, r.end_date, r.abroad, v_amount, r.estimated_cost);
    IF r.source = 'team_event' THEN v_tier := r.approval_tier; END IF;
  ELSIF r.status = 'awaiting_finance' AND v_amount = 0 AND NOT r.abroad AND r.estimated_cost = 0 THEN
    v_status := 'hr_approved';   -- nothing left for Finance
  END IF;

  UPDATE ooo_requests SET
    per_diem_days = v_days, per_diem_rate = v_rate,
    per_diem_rate_id = CASE WHEN v_amount > 0 THEN p_rate_id END,
    per_diem_activity = CASE WHEN v_amount > 0 THEN coalesce(v_rr.activity, 'Custom rate') END,
    per_diem_status = CASE WHEN v_amount > 0 THEN 'awaiting_finance' ELSE 'none' END,
    finance_decision = NULL, finance_decision_at = NULL, finance_reviewer_id = NULL,
    per_diem_set_by = auth.uid(), per_diem_set_at = now(),
    approval_tier = v_tier, status = v_status
  WHERE id = p_id RETURNING * INTO r;

  SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = r.user_id;
  PERFORM public.away_notify(ARRAY[r.user_id], 'Per diem set by HR',
    CASE WHEN v_amount > 0
      THEN 'Per diem for your ' || public.away_label(r.absence_type) || ' — ' || coalesce(r.destination, '') || ': '
           || v_days || ' day(s) × KES ' || to_char(v_rate, 'FM999,999,990.00') || '. Finance confirms it before it is paid.'
      ELSE 'There is no per diem on your ' || public.away_label(r.absence_type) || ' — ' || coalesce(r.destination, '') || '.' END);
  IF r.status = 'hr_approved' AND v_amount > 0 THEN
    PERFORM public.away_notify(ARRAY(SELECT public.finance_ids()), 'Per diem to approve (Finance)',
      v_name || ': ' || public.away_label(r.absence_type) || ' — ' || coalesce(r.destination, '') || ', '
        || to_char(r.start_date, 'Dy DD Mon') || '. KES ' || to_char(v_amount, 'FM999,999,990.00') || ' — open Away Approvals.');
  END IF;
  RETURN r;
END;
$$;

-- Plans HR can set per diem on (open, not yet paid, not ended over 60 days ago)
CREATE OR REPLACE FUNCTION public.away_plans_for_per_diem()
RETURNS TABLE (
  id uuid, user_id uuid, employee_name text, employee_no text, department text,
  absence_type text, destination text, abroad boolean, start_date date, end_date date, total_days numeric,
  reason text, status text, source text, estimated_cost numeric,
  per_diem_days numeric, per_diem_rate numeric, per_diem_rate_id uuid, per_diem_activity text, per_diem_status text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN RAISE EXCEPTION 'Only HR sets per diem'; END IF;
  RETURN QUERY
  SELECT o.id, o.user_id, trim(p.first_name || ' ' || p.last_name), p.employee_id::text, d.name::text,
         o.absence_type, o.destination, o.abroad, o.start_date, o.end_date, o.total_days,
         o.reason, o.status, o.source, o.estimated_cost,
         o.per_diem_days, o.per_diem_rate, o.per_diem_rate_id, o.per_diem_activity, o.per_diem_status
  FROM ooo_requests o
  JOIN users_profile p ON p.id = o.user_id
  LEFT JOIN departments d ON d.id = p.department_id
  WHERE o.status IN ('pending', 'hod_approved', 'awaiting_finance', 'hr_approved')
    AND o.per_diem_run_id IS NULL
    AND o.end_date >= current_date - 60
  ORDER BY o.start_date, p.first_name;
END;
$$;

-- ─── 5. Finance step also covers per diem added to an approved plan ─────────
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
  ELSIF (r.status = 'awaiting_finance' OR (r.status = 'hr_approved' AND r.per_diem_status = 'awaiting_finance'))
        AND public.auth_has_role(ARRAY['finance','super_admin']) THEN
    RETURN 'finance';
  END IF;
  RETURN NULL;
END;
$$;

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
  r        ooo_requests%ROWTYPE;
  v_step   text;
  v_tier   text;
  v_next   text;
  v_me     uuid := auth.uid();
  v_name   text;
  v_what   text;
  v_pd_only boolean;
  v_days   numeric;
  v_rate   numeric;
BEGIN
  SELECT * INTO r FROM ooo_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Away plan not found'; END IF;
  IF r.user_id = v_me THEN RAISE EXCEPTION 'You cannot approve your own plan'; END IF;
  v_step := public.away_plan_my_step(p_id);
  IF v_step IS NULL THEN
    RAISE EXCEPTION '%', CASE
      WHEN r.status = 'pending'          THEN 'This plan is waiting for the HOD. HR can step in if the HOD is away or after 2 working days.'
      WHEN r.status = 'hod_approved'     THEN 'This plan is waiting for HR'
      WHEN r.status = 'awaiting_finance' OR r.per_diem_status = 'awaiting_finance' THEN 'This plan is waiting for Finance'
      ELSE 'This plan is not waiting for a decision' END;
  END IF;
  IF NOT p_approve AND length(coalesce(trim(p_comments), '')) < 3 THEN RAISE EXCEPTION 'Give a reason for declining'; END IF;

  v_tier := coalesce(r.approval_tier, 'hod_hr');
  SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = r.user_id;
  v_what := public.away_label(r.absence_type) || ' — ' || coalesce(r.destination, '') || ', ' || to_char(r.start_date, 'Dy DD Mon');

  IF v_step IN ('hod', 'hod_by_hr') THEN
    IF NOT p_approve THEN
      v_next := 'hod_rejected';
    ELSIF v_tier = 'hod' THEN
      v_next := 'hr_approved';
    ELSIF v_step = 'hod_by_hr' THEN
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
  ELSE  -- finance: the whole plan (abroad / costs / per diem), or only per diem added to an approved plan
    v_pd_only := r.status = 'hr_approved';
    v_days := coalesce(p_per_diem_days, r.per_diem_days);
    v_rate := coalesce(p_per_diem_rate, r.per_diem_rate);
    IF v_days > r.end_date - r.start_date + 1 THEN
      RAISE EXCEPTION 'Per diem days cannot be more than the % day(s) of the plan', r.end_date - r.start_date + 1;
    END IF;
    IF v_days < 0 OR v_rate < 0 THEN RAISE EXCEPTION 'Amounts cannot be negative'; END IF;
    v_next := CASE WHEN v_pd_only OR p_approve THEN 'hr_approved' ELSE 'finance_rejected' END;
    UPDATE ooo_requests SET status = v_next, finance_reviewer_id = v_me,
      finance_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      finance_decision_at = now(), finance_comments = nullif(trim(p_comments), ''),
      per_diem_days = v_days, per_diem_rate = v_rate,
      per_diem_status = CASE WHEN v_days * v_rate = 0 THEN 'none' WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      per_diem_via_payroll = coalesce(p_via_payroll, per_diem_via_payroll)
    WHERE id = p_id;
  END IF;

  IF v_step = 'finance' AND v_pd_only THEN
    PERFORM public.away_notify(ARRAY[r.user_id], CASE WHEN p_approve THEN 'Per diem approved' ELSE 'Per diem declined' END,
      'Per diem for your ' || v_what || CASE WHEN p_approve THEN ' is approved.' ELSE ' was declined: ' || trim(p_comments) END);
  ELSE
    PERFORM public.away_notify(ARRAY[r.user_id],
      CASE WHEN v_next = 'hr_approved' THEN 'Away plan approved'
           WHEN v_next LIKE '%rejected' THEN 'Away plan declined'
           ELSE 'Away plan: step approved' END,
      'Your ' || v_what || CASE
        WHEN v_next = 'hr_approved' THEN ' is approved.'
        WHEN v_next LIKE '%rejected' THEN ' was declined: ' || trim(p_comments)
        WHEN v_next = 'hod_approved' THEN ' was approved by your HOD and is now with HR.'
        ELSE ' is now with Finance.' END);
  END IF;
  IF v_next = 'hod_approved' THEN
    PERFORM public.away_notify(ARRAY(SELECT public.hr_admin_ids()), 'Away plan to approve (HR)',
      v_name || ': ' || v_what || '. Approved by the HOD — open Away Approvals (set any per diem first).');
  ELSIF v_next = 'awaiting_finance' THEN
    PERFORM public.away_notify(ARRAY(SELECT public.finance_ids()), 'Away plan to approve (Finance)',
      v_name || ': ' || v_what || '. Has per diem, costs or travel abroad — open Away Approvals.');
  ELSIF v_next = 'hr_approved' AND v_tier = 'hod' AND v_step IN ('hod', 'hod_by_hr') THEN
    PERFORM public.away_notify(ARRAY(SELECT h FROM public.hr_admin_ids() h WHERE h <> v_me), 'Away plan approved by HOD',
      v_name || ': ' || v_what || '. Add per diem on Away Approvals → Per diem if it applies.');
  END IF;

  SELECT * INTO r FROM ooo_requests WHERE id = p_id;
  RETURN r;
END;
$$;

-- Same list as 090 plus per diem details (return type changes, so recreate)
DROP FUNCTION IF EXISTS public.away_plans_to_decide();
CREATE OR REPLACE FUNCTION public.away_plans_to_decide()
RETURNS TABLE (
  id uuid, user_id uuid, employee_name text, employee_no text, department text,
  absence_type text, destination text, abroad boolean, start_date date, end_date date, total_days numeric,
  reason text, handover_notes text, emergency_contact text, per_diem_days numeric, per_diem_rate numeric,
  estimated_cost numeric, per_diem_via_payroll boolean, approval_tier text, status text,
  is_retrospective boolean, source text, submitted_at timestamptz, hod_comments text, hr_comments text,
  per_diem_status text, per_diem_activity text, my_step text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.user_id, trim(p.first_name || ' ' || p.last_name), p.employee_id::text, d.name::text,
         o.absence_type, o.destination, o.abroad, o.start_date, o.end_date, o.total_days,
         o.reason, o.handover_notes, o.emergency_contact, o.per_diem_days, o.per_diem_rate,
         o.estimated_cost, o.per_diem_via_payroll, coalesce(o.approval_tier, 'hod_hr'), o.status,
         o.is_retrospective, o.source, o.submitted_at, o.hod_comments, o.hr_comments,
         o.per_diem_status, o.per_diem_activity, public.away_plan_my_step(o.id)
  FROM ooo_requests o
  JOIN users_profile p ON p.id = o.user_id
  LEFT JOIN departments d ON d.id = p.department_id
  WHERE (o.status IN ('pending', 'hod_approved', 'awaiting_finance')
         OR (o.status = 'hr_approved' AND o.per_diem_status = 'awaiting_finance'))
    AND public.away_plan_my_step(o.id) IS NOT NULL
  ORDER BY o.start_date, o.submitted_at;
$$;

-- ─── 6. Payroll pays only per diem Finance approved ─────────────────────────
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
  IF v_run.status = 'draft' THEN
    v_end := (make_date(v_run.pay_period_year, v_run.pay_period_month, 1) + interval '1 month - 1 day')::date;
    UPDATE ooo_requests SET per_diem_run_id = NULL WHERE per_diem_run_id = p_run_id;
    UPDATE ooo_requests o SET per_diem_run_id = p_run_id
    FROM users_profile p
    WHERE p.id = o.user_id AND p.is_active AND p.payroll_active
      AND o.status = 'hr_approved' AND o.per_diem_status = 'approved' AND o.per_diem_via_payroll
      AND o.per_diem_days > 0 AND o.per_diem_rate > 0
      AND o.per_diem_run_id IS NULL AND o.end_date <= v_end
      AND NOT EXISTS (SELECT 1 FROM payroll_run_exclusions x WHERE x.run_id = p_run_id AND x.user_id = o.user_id);
  END IF;
  RETURN QUERY SELECT o.user_id, sum(o.per_diem_days), round(sum(o.per_diem_days * o.per_diem_rate), 2), count(*)::int
    FROM ooo_requests o WHERE o.per_diem_run_id = p_run_id GROUP BY o.user_id;
END;
$$;

-- ─── 7. Grants ───────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.away_plan_submit(text, date, date, text, text, boolean, text, text, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plan_set_per_diem(uuid, uuid, numeric, numeric) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plans_for_per_diem() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.away_plans_to_decide() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.away_plan_submit(text, date, date, text, text, boolean, text, text, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plan_set_per_diem(uuid, uuid, numeric, numeric) TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plans_for_per_diem() TO authenticated;
GRANT EXECUTE ON FUNCTION public.away_plans_to_decide() TO authenticated;

NOTIFY pgrst, 'reload schema';
