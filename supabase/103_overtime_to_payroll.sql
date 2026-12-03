-- 103: Approved overtime flows into payroll (and can't be self-approved)
--
-- Before: approved overtime had to be typed onto the payroll run by hand, and
-- the rules on overtime_requests let an employee change ANY field of their own
-- request — including the HOD/HR approval — and a HOD approve their own.
--
-- 1. Requests: staff submit (pending only) and can cancel while pending. The
--    type is set from the date: weekend (Sat/Sun) or public holiday override
--    what was chosen; otherwise weekday or night as requested. Hours past
--    midnight count (end before start = next day); 0.5–16 h per request.
-- 2. Decisions through overtime_decide(): the HOD of the employee's department
--    first (HR stands in when no HOD is available), then HR. Nobody decides
--    their own. A reason is needed to reject.
-- 3. Payroll: claim_payroll_overtime(run) attaches approved, unpaid overtime
--    dated up to the end of the run's month to that run and prices it:
--        hours × (basic salary ÷ normal monthly hours) × multiplier
--    The price is stored on each request (paper trail). Recompute re-claims;
--    removing someone from the run releases their overtime to the next run.
-- 4. Settings (payroll_settings, editable): normal monthly hours 195 (45-hour
--    week) and multipliers 1.5 weekday/night, 2.0 weekend/public holiday
--    (Regulation of Wages (General) Order) — confirm with payroll.
--
-- Run before uploading the matching frontend. Safe to run more than once.

-- ─── Settings ────────────────────────────────────────────────────────────────
INSERT INTO public.payroll_settings (setting_key, setting_value, description, effective_from) VALUES
  ('overtime_normal_hours_per_month', '195'::jsonb, 'Normal hours per month for the overtime hourly rate (basic ÷ hours); 195 = 45 h/week', '2026-01-01'),
  ('overtime_rate_weekday',           '1.5'::jsonb, 'Overtime multiplier on normal working days', '2026-01-01'),
  ('overtime_rate_night',             '1.5'::jsonb, 'Overtime multiplier for night work', '2026-01-01'),
  ('overtime_rate_weekend',           '2.0'::jsonb, 'Overtime multiplier on rest days (Saturday/Sunday)', '2026-01-01'),
  ('overtime_rate_public_holiday',    '2.0'::jsonb, 'Overtime multiplier on public holidays', '2026-01-01')
ON CONFLICT (setting_key) DO NOTHING;

-- ─── Pricing kept on each request ───────────────────────────────────────────
ALTER TABLE public.overtime_requests
  ADD COLUMN IF NOT EXISTS paid_hours        numeric(6,2),
  ADD COLUMN IF NOT EXISTS hourly_rate       numeric(12,4),
  ADD COLUMN IF NOT EXISTS rate_multiplier   numeric(4,2),
  ADD COLUMN IF NOT EXISTS overtime_amount   numeric(12,2),
  ADD COLUMN IF NOT EXISTS priced_at         timestamptz;

CREATE OR REPLACE FUNCTION public.overtime_effective_hours(p_hours numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_hours <= 0 THEN p_hours + 24 ELSE p_hours END;   -- past midnight
$$;

-- ─── 1. Requests ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.overtime_request_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE v_h numeric;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF length(coalesce(trim(NEW.reason), '')) < 5 THEN RAISE EXCEPTION 'Say briefly why the overtime was needed'; END IF;
    v_h := public.overtime_effective_hours(extract(epoch FROM (NEW.end_time - NEW.start_time)) / 3600);
    IF v_h < 0.5 OR v_h > 16 THEN RAISE EXCEPTION 'Overtime must be between 30 minutes and 16 hours'; END IF;
    IF NEW.date > (now() AT TIME ZONE 'Africa/Nairobi')::date + 31 OR NEW.date < (now() AT TIME ZONE 'Africa/Nairobi')::date - 62 THEN
      RAISE EXCEPTION 'Overtime must be within the last two months (or planned within a month)';
    END IF;
    IF current_user IN ('authenticated', 'anon') THEN       -- submitted from the app: always starts pending
      NEW.hod_status := 'pending'; NEW.hr_status := 'pending'; NEW.status := 'pending';
      NEW.hod_approved_by := NULL; NEW.hod_approved_at := NULL; NEW.hr_approved_by := NULL; NEW.hr_approved_at := NULL;
      NEW.included_in_payroll_run := NULL; NEW.overtime_amount := NULL; NEW.hourly_rate := NULL;
      NEW.rate_multiplier := NULL; NEW.paid_hours := NULL; NEW.priced_at := NULL;
    END IF;
  END IF;
  -- the date decides weekend / public holiday (they pay double)
  IF public.is_public_holiday(NEW.date) THEN NEW.overtime_type := 'public_holiday';
  ELSIF extract(isodow FROM NEW.date) > 5 THEN NEW.overtime_type := 'weekend';
  ELSIF NEW.overtime_type NOT IN ('weekday', 'night') THEN NEW.overtime_type := 'weekday';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS aa_overtime_request_guard ON public.overtime_requests;
CREATE TRIGGER aa_overtime_request_guard BEFORE INSERT OR UPDATE ON public.overtime_requests
  FOR EACH ROW EXECUTE FUNCTION public.overtime_request_guard();

DROP POLICY IF EXISTS "overtime_own"    ON public.overtime_requests;
DROP POLICY IF EXISTS "overtime_hod"    ON public.overtime_requests;
DROP POLICY IF EXISTS "overtime_hr_all" ON public.overtime_requests;
DROP POLICY IF EXISTS overtime_read     ON public.overtime_requests;
DROP POLICY IF EXISTS overtime_submit   ON public.overtime_requests;
CREATE POLICY overtime_read ON public.overtime_requests FOR SELECT TO authenticated USING (
  user_id = auth.uid()
  OR public.auth_has_role(ARRAY['hr_admin', 'super_admin', 'ceo', 'finance', 'auditor'])
  OR (public.auth_has_role(ARRAY['hod']) AND EXISTS (
        SELECT 1 FROM public.users_profile me JOIN public.users_profile emp ON emp.department_id = me.department_id
        WHERE me.id = auth.uid() AND emp.id = overtime_requests.user_id)));
CREATE POLICY overtime_submit ON public.overtime_requests FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());
REVOKE UPDATE, DELETE ON public.overtime_requests FROM authenticated, anon;

-- The summary view showed everyone's overtime to every signed-in user
DO $$
BEGIN
  IF to_regclass('public.v_overtime_summary') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON public.v_overtime_summary FROM PUBLIC, anon, authenticated';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.overtime_cancel(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r overtime_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM overtime_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.user_id <> auth.uid() THEN RAISE EXCEPTION 'Overtime request not found'; END IF;
  IF r.status NOT IN ('pending', 'hod_approved') THEN RAISE EXCEPTION 'Only a request still waiting can be cancelled'; END IF;
  UPDATE overtime_requests SET status = 'cancelled' WHERE id = p_id;
END;
$$;

-- Status follows the HOD/HR decisions, but a cancelled request stays cancelled (062's trigger)
CREATE OR REPLACE FUNCTION public.sync_overtime_status()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'cancelled' THEN
    NULL;
  ELSIF NEW.hod_status = 'rejected' OR NEW.hr_status = 'rejected' THEN
    NEW.status := 'rejected';
  ELSIF NEW.hod_status = 'approved' AND NEW.hr_status = 'approved' THEN
    NEW.status := 'approved';
  ELSIF NEW.hod_status = 'approved' THEN
    NEW.status := 'hod_approved';
  ELSE
    NEW.status := 'pending';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ─── 2. Decisions ────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.overtime_decide(p_id uuid, p_approve boolean, p_comment text DEFAULT NULL)
RETURNS public.overtime_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r       overtime_requests%ROWTYPE;
  v_me    uuid := auth.uid();
  v_hr    boolean := public.auth_has_role(ARRAY['hr_admin', 'super_admin']);
  v_hod   boolean;
  v_name  text;
  v_what  text;
BEGIN
  SELECT * INTO r FROM overtime_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Overtime request not found'; END IF;
  IF r.user_id = v_me THEN RAISE EXCEPTION 'You cannot approve your own overtime'; END IF;
  IF NOT p_approve AND length(coalesce(trim(p_comment), '')) < 3 THEN RAISE EXCEPTION 'Give a reason for rejecting'; END IF;
  v_hod := v_me IN (SELECT public.department_hods(r.user_id));
  v_what := to_char(r.date, 'Dy DD Mon') || ', ' || round(public.overtime_effective_hours(r.hours), 2) || ' h';

  IF r.status = 'pending' THEN
    IF NOT (v_hod OR (v_hr AND NOT EXISTS (SELECT 1 FROM public.department_hods_available(r.user_id, current_date)))) THEN
      RAISE EXCEPTION 'This request is waiting for the employee''s HOD (HR can step in when no HOD is available)';
    END IF;
    UPDATE overtime_requests SET hod_status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      hod_approved_by = v_me, hod_approved_at = now(), hod_comment = nullif(trim(p_comment), '')
    WHERE id = p_id RETURNING * INTO r;
    IF p_approve THEN
      INSERT INTO notifications (user_id, title, message, type, is_read)
      SELECT h, 'Overtime to approve (HR)', 'Overtime ' || v_what || ' approved by the HOD — open Overtime Requests.', 'payroll', false
      FROM public.hr_admin_ids() h WHERE h <> r.user_id;
    END IF;
  ELSIF r.status = 'hod_approved' THEN
    IF NOT v_hr THEN RAISE EXCEPTION 'This request is waiting for HR'; END IF;
    UPDATE overtime_requests SET hr_status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
      hr_approved_by = v_me, hr_approved_at = now(), hr_comment = nullif(trim(p_comment), '')
    WHERE id = p_id RETURNING * INTO r;
  ELSE
    RAISE EXCEPTION 'This request is not waiting for a decision';
  END IF;

  INSERT INTO notifications (user_id, title, message, type, is_read)
  VALUES (r.user_id,
    CASE WHEN NOT p_approve THEN 'Overtime declined' WHEN r.status = 'approved' THEN 'Overtime approved' ELSE 'Overtime: HOD approved' END,
    'Your overtime on ' || v_what || CASE WHEN NOT p_approve THEN ' was declined: ' || trim(p_comment)
      WHEN r.status = 'approved' THEN ' is approved and will be paid with the next payroll.' ELSE ' was approved by your HOD and is now with HR.' END,
    'payroll', false);
  RETURN r;
END;
$$;

-- ─── 3. Payroll ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_payroll_overtime(p_run_id uuid)
RETURNS TABLE (user_id uuid, hours numeric, amount numeric, requests integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run   payroll_runs%ROWTYPE;
  v_end   date;
  v_hours numeric := coalesce((SELECT (setting_value #>> '{}')::numeric FROM payroll_settings WHERE setting_key = 'overtime_normal_hours_per_month'), 195);
  v_wd    numeric := coalesce((SELECT (setting_value #>> '{}')::numeric FROM payroll_settings WHERE setting_key = 'overtime_rate_weekday'), 1.5);
  v_ni    numeric := coalesce((SELECT (setting_value #>> '{}')::numeric FROM payroll_settings WHERE setting_key = 'overtime_rate_night'), 1.5);
  v_we    numeric := coalesce((SELECT (setting_value #>> '{}')::numeric FROM payroll_settings WHERE setting_key = 'overtime_rate_weekend'), 2.0);
  v_ph    numeric := coalesce((SELECT (setting_value #>> '{}')::numeric FROM payroll_settings WHERE setting_key = 'overtime_rate_public_holiday'), 2.0);
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin', 'super_admin']) THEN
    RAISE EXCEPTION 'Only HR admin or super admin can compute payroll';
  END IF;
  SELECT * INTO v_run FROM payroll_runs WHERE id = p_run_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;

  IF v_run.status = 'draft' THEN
    v_end := (make_date(v_run.pay_period_year, v_run.pay_period_month, 1) + interval '1 month - 1 day')::date;
    UPDATE overtime_requests SET included_in_payroll_run = NULL, overtime_amount = NULL, hourly_rate = NULL,
      rate_multiplier = NULL, paid_hours = NULL, priced_at = NULL
    WHERE included_in_payroll_run = p_run_id;
    UPDATE overtime_requests o SET
      included_in_payroll_run = p_run_id,
      paid_hours      = round(public.overtime_effective_hours(o.hours), 2),
      hourly_rate     = round(coalesce(p.basic_salary, 0) / nullif(v_hours, 0), 4),
      rate_multiplier = CASE o.overtime_type WHEN 'night' THEN v_ni WHEN 'weekend' THEN v_we WHEN 'public_holiday' THEN v_ph ELSE v_wd END,
      overtime_amount = round(round(public.overtime_effective_hours(o.hours), 2) * (coalesce(p.basic_salary, 0) / nullif(v_hours, 0))
                              * CASE o.overtime_type WHEN 'night' THEN v_ni WHEN 'weekend' THEN v_we WHEN 'public_holiday' THEN v_ph ELSE v_wd END, 2),
      priced_at = now()
    FROM users_profile p
    WHERE p.id = o.user_id AND p.is_active AND p.payroll_active
      AND o.status = 'approved' AND o.included_in_payroll_run IS NULL AND o.date <= v_end
      AND NOT EXISTS (SELECT 1 FROM payroll_run_exclusions x WHERE x.run_id = p_run_id AND x.user_id = o.user_id);
  END IF;

  RETURN QUERY SELECT o.user_id, sum(o.paid_hours), sum(o.overtime_amount), count(*)::int
    FROM overtime_requests o WHERE o.included_in_payroll_run = p_run_id GROUP BY o.user_id;
END;
$$;

-- Someone taken off a run: their overtime waits for the next run
CREATE OR REPLACE FUNCTION public.overtime_release_on_exclusion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE overtime_requests SET included_in_payroll_run = NULL, overtime_amount = NULL, hourly_rate = NULL,
    rate_multiplier = NULL, paid_hours = NULL, priced_at = NULL
  WHERE included_in_payroll_run = NEW.run_id AND user_id = NEW.user_id;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS overtime_release ON public.payroll_run_exclusions;
CREATE TRIGGER overtime_release AFTER INSERT ON public.payroll_run_exclusions
  FOR EACH ROW EXECUTE FUNCTION public.overtime_release_on_exclusion();

-- Audit trail for overtime decisions (100)
DROP TRIGGER IF EXISTS audit_overtime_requests ON public.overtime_requests;
CREATE TRIGGER audit_overtime_requests AFTER INSERT OR UPDATE OR DELETE ON public.overtime_requests
  FOR EACH ROW EXECUTE FUNCTION public.log_audit();

REVOKE ALL ON FUNCTION public.overtime_cancel(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.overtime_decide(uuid, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.claim_payroll_overtime(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.overtime_release_on_exclusion() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.overtime_cancel(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.overtime_decide(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_payroll_overtime(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
