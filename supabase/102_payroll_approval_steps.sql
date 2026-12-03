-- 102: Payroll approvals go through the server (Finance/CEO could not approve)
--
-- Reported: Finance clicking Approve on the November run got
--   "new row violates row-level security policy for table payroll_runs".
-- Cause (031): Finance's update rule only covered runs that are
-- pending_finance, and with no separate WITH CHECK the same condition applied
-- to the result — so moving the run on to pending_ceo was refused. The CEO's
-- rule had the same flaw. (Earlier runs were imported as paid, so this never
-- showed.) Simply loosening the rule would let Finance set ANY status, so:
--
-- payroll_run_action(run, action, comments) — only the next step, only by the
-- right role (main or second role):
--   submit            draft / rejected → pending_hr        HR admin, super admin
--   approve_hr        pending_hr       → pending_finance   HR admin, super admin
--   approve_finance   pending_finance  → pending_ceo       Finance, super admin
--   approve_ceo       pending_ceo      → approved          CEO, super admin
--   reject_*          that step        → rejected          same roles (reason required)
--   mark_paid         approved         → paid              Finance, HR admin, super admin
-- Each step is written to payroll_audit_log and the next people are notified.
-- Finance's and the CEO's direct update rules are removed (no longer needed).
--
-- Run before uploading the matching frontend. Safe to run more than once.

CREATE OR REPLACE FUNCTION public.payroll_run_action(p_run_id uuid, p_action text, p_comments text DEFAULT NULL)
RETURNS public.payroll_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r       payroll_runs%ROWTYPE;
  v_me    uuid := auth.uid();
  v_from  text[];
  v_to    text;
  v_roles text[];
  v_name  text;
  v_mon   text;
  v_old   text;
  v_tell  text[];          -- roles to notify
  v_msg   text;
BEGIN
  CASE p_action
    WHEN 'submit'          THEN v_from := ARRAY['draft', 'rejected']; v_to := 'pending_hr';      v_roles := ARRAY['hr_admin', 'super_admin'];
    WHEN 'approve_hr'      THEN v_from := ARRAY['pending_hr'];        v_to := 'pending_finance'; v_roles := ARRAY['hr_admin', 'super_admin'];
    WHEN 'reject_hr'       THEN v_from := ARRAY['pending_hr'];        v_to := 'rejected';        v_roles := ARRAY['hr_admin', 'super_admin'];
    WHEN 'approve_finance' THEN v_from := ARRAY['pending_finance'];   v_to := 'pending_ceo';     v_roles := ARRAY['finance', 'super_admin'];
    WHEN 'reject_finance'  THEN v_from := ARRAY['pending_finance'];   v_to := 'rejected';        v_roles := ARRAY['finance', 'super_admin'];
    WHEN 'approve_ceo'     THEN v_from := ARRAY['pending_ceo'];       v_to := 'approved';        v_roles := ARRAY['ceo', 'super_admin'];
    WHEN 'reject_ceo'      THEN v_from := ARRAY['pending_ceo'];       v_to := 'rejected';        v_roles := ARRAY['ceo', 'super_admin'];
    WHEN 'mark_paid'       THEN v_from := ARRAY['approved'];          v_to := 'paid';            v_roles := ARRAY['finance', 'hr_admin', 'super_admin'];
    ELSE RAISE EXCEPTION 'Unknown payroll action: %', p_action;
  END CASE;

  IF NOT public.auth_has_role(v_roles) THEN
    RAISE EXCEPTION 'This step is for %', array_to_string(
      ARRAY(SELECT replace(replace(x, '_admin', ' admin'), '_', ' ') FROM unnest(v_roles) x), ', ');
  END IF;
  SELECT * INTO r FROM payroll_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll run not found'; END IF;
  IF NOT (r.status = ANY (v_from)) THEN
    RAISE EXCEPTION 'This run is % — it is not waiting for this step', replace(r.status, '_', ' ');
  END IF;
  IF p_action LIKE 'reject_%' AND length(coalesce(trim(p_comments), '')) < 3 THEN
    RAISE EXCEPTION 'Give a reason for rejecting';
  END IF;
  v_old := r.status;

  UPDATE payroll_runs SET
    status = v_to,
    prepared_by         = CASE WHEN p_action = 'submit' THEN coalesce(prepared_by, v_me) ELSE prepared_by END,
    prepared_at         = CASE WHEN p_action = 'submit' THEN now() ELSE prepared_at END,
    hr_reviewer_id      = CASE WHEN p_action IN ('approve_hr', 'reject_hr') THEN v_me ELSE hr_reviewer_id END,
    hr_approved_at      = CASE WHEN p_action IN ('approve_hr', 'reject_hr') THEN now() ELSE hr_approved_at END,
    hr_comments         = CASE WHEN p_action IN ('approve_hr', 'reject_hr') THEN nullif(trim(p_comments), '') ELSE hr_comments END,
    finance_reviewer_id = CASE WHEN p_action IN ('approve_finance', 'reject_finance') THEN v_me ELSE finance_reviewer_id END,
    finance_approved_at = CASE WHEN p_action IN ('approve_finance', 'reject_finance') THEN now() ELSE finance_approved_at END,
    finance_comments    = CASE WHEN p_action IN ('approve_finance', 'reject_finance') THEN nullif(trim(p_comments), '') ELSE finance_comments END,
    ceo_reviewer_id     = CASE WHEN p_action IN ('approve_ceo', 'reject_ceo') THEN v_me ELSE ceo_reviewer_id END,
    ceo_approved_at     = CASE WHEN p_action IN ('approve_ceo', 'reject_ceo') THEN now() ELSE ceo_approved_at END,
    ceo_comments        = CASE WHEN p_action IN ('approve_ceo', 'reject_ceo') THEN nullif(trim(p_comments), '') ELSE ceo_comments END
  WHERE id = p_run_id
  RETURNING * INTO r;

  INSERT INTO payroll_audit_log (run_id, actor_id, action, old_values, new_values, notes)
  VALUES (p_run_id, v_me, p_action, jsonb_build_object('status', v_old), jsonb_build_object('status', v_to), nullif(trim(p_comments), ''));

  -- Tell whoever is next
  SELECT trim(first_name || ' ' || last_name) INTO v_name FROM users_profile WHERE id = v_me;
  v_mon := to_char(make_date(r.pay_period_year, r.pay_period_month, 1), 'FMMonth YYYY');
  v_tell := CASE v_to WHEN 'pending_hr' THEN ARRAY['hr_admin'] WHEN 'pending_finance' THEN ARRAY['finance']
                      WHEN 'pending_ceo' THEN ARRAY['ceo'] WHEN 'approved' THEN ARRAY['hr_admin', 'finance']
                      WHEN 'rejected' THEN ARRAY['hr_admin'] ELSE ARRAY[]::text[] END;
  v_msg := CASE v_to
    WHEN 'rejected' THEN 'The ' || v_mon || ' payroll was rejected by ' || coalesce(v_name, 'a reviewer') || ': ' || trim(p_comments)
    WHEN 'approved' THEN 'The ' || v_mon || ' payroll was approved by ' || coalesce(v_name, 'the CEO') || '. It can be paid and payslips released.'
    ELSE 'The ' || v_mon || ' payroll is waiting for your approval (' || coalesce(v_name, '') || ' moved it on). Open Payroll Inbox.' END;
  INSERT INTO notifications (user_id, title, message, type, is_read)
  SELECT p.id, CASE WHEN v_to = 'rejected' THEN 'Payroll rejected' WHEN v_to = 'approved' THEN 'Payroll approved' ELSE 'Payroll to approve' END,
         v_msg, 'payroll', false
  FROM users_profile p
  WHERE coalesce(p.is_active, true) AND p.id <> v_me AND (p.role = ANY (v_tell) OR p.secondary_role = ANY (v_tell));

  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.payroll_run_action(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_run_action(uuid, text, text) TO authenticated;

-- Finance and the CEO now act through payroll_run_action only
DROP POLICY IF EXISTS payroll_runs_finance_update ON public.payroll_runs;
DROP POLICY IF EXISTS payroll_runs_ceo_update ON public.payroll_runs;

-- Their read rules also missed people who hold the role as a SECOND role
DROP POLICY IF EXISTS payroll_runs_finance_read ON public.payroll_runs;
CREATE POLICY payroll_runs_finance_read ON public.payroll_runs FOR SELECT TO authenticated
  USING (status IN ('pending_finance', 'pending_ceo', 'approved', 'paid')
         AND public.auth_has_role(ARRAY['finance', 'hr_admin', 'super_admin']));
DROP POLICY IF EXISTS payroll_runs_ceo_read ON public.payroll_runs;
CREATE POLICY payroll_runs_ceo_read ON public.payroll_runs FOR SELECT TO authenticated
  USING (status IN ('pending_ceo', 'approved', 'paid') AND public.auth_has_role(ARRAY['ceo', 'super_admin']));
DROP POLICY IF EXISTS payroll_lines_finance_ceo_read ON public.payroll_lines;
CREATE POLICY payroll_lines_finance_ceo_read ON public.payroll_lines FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.payroll_runs pr WHERE pr.id = run_id
                 AND pr.status IN ('pending_finance', 'pending_ceo', 'approved', 'paid'))
         AND public.auth_has_role(ARRAY['finance', 'ceo', 'super_admin']));

NOTIFY pgrst, 'reload schema';
