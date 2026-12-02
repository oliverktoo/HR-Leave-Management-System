-- 099: Send a payroll run back to draft
--
-- A run waiting for HR, Finance or the CEO (or one that was rejected) can be
-- returned to draft by HR admin or super admin, with a reason, so it can be
-- corrected and recomputed. Unlike "Create Revision", everything on the run
-- is kept: entered variable pay, staff removed from the run, final dues,
-- unpaid-day decisions and per diem. The approval steps start again.
-- Approved or paid runs cannot be returned. Logged in payroll_audit_log;
-- Finance and the CEO are told.
--
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.payroll_return_to_draft(p_run_id uuid, p_reason text)
RETURNS public.payroll_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r      payroll_runs%ROWTYPE;
  v_name text;
  v_mon  text;
  v_old  text;
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin', 'super_admin']) THEN
    RAISE EXCEPTION 'Only HR admin or super admin can send a run back to draft';
  END IF;
  IF length(coalesce(trim(p_reason), '')) < 3 THEN RAISE EXCEPTION 'Give a reason'; END IF;
  SELECT * INTO r FROM payroll_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF r.status NOT IN ('pending_hr', 'pending_finance', 'pending_ceo', 'rejected') THEN
    RAISE EXCEPTION 'Only a run that is not yet approved can go back to draft (this run is %)', replace(r.status, '_', ' ');
  END IF;
  v_old := r.status;

  UPDATE payroll_runs SET status = 'draft',
    hr_reviewer_id = NULL, hr_approved_at = NULL,
    finance_reviewer_id = NULL, finance_approved_at = NULL,
    ceo_reviewer_id = NULL, ceo_approved_at = NULL
  WHERE id = p_run_id RETURNING * INTO r;

  INSERT INTO payroll_audit_log (run_id, actor_id, action, old_values, new_values, notes)
  VALUES (p_run_id, auth.uid(), 'returned_to_draft',
          jsonb_build_object('status', v_old), jsonb_build_object('status', 'draft'), trim(p_reason));

  SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = auth.uid();
  v_mon := to_char(make_date(r.pay_period_year, r.pay_period_month, 1), 'FMMonth YYYY');
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT p.id, 'Payroll returned to draft',
         coalesce(v_name, 'HR') || ' sent the ' || v_mon || ' payroll back to draft: ' || trim(p_reason)
           || '. It will come to you again once it is resubmitted.', 'payroll', false
  FROM users_profile p
  WHERE coalesce(p.is_active, true) AND p.id <> auth.uid()
    AND (p.role IN ('finance', 'ceo') OR p.secondary_role IN ('finance', 'ceo'));
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.payroll_return_to_draft(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_return_to_draft(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
