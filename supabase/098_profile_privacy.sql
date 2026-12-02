-- 098: Staff can no longer read colleagues' salary, bank, tax and face data
--
-- Since 072 every signed-in employee could read every column of every staff
-- profile, including salary, bank account, KRA/NSSF/SHA numbers and face data.
--
--  1. users_profile: signed-in users can read only the NON-sensitive columns
--     (names, department, role, contacts, licence fields …). The sensitive ones
--     (listed in public.profile_private_columns()) are no longer readable
--     directly by anyone using the app. Writing is unchanged (HR still edits
--     them; the 072 column guard still applies).
--  2. users_profile_safe: a view with every column. The sensitive ones show
--     their value only for your own profile or to HR admin, super admin,
--     Finance, the CEO and auditors; for anyone else they are blank (NULL).
--     The app reads salary/bank/tax/face data through this view.
--  3. v_ghost_worker_check and v_payroll_headcount (bank details, salary
--     totals) were readable by every signed-in user: now HR admin, super admin,
--     Finance, CEO and auditors only.
--
-- Adding a column to users_profile later? Run SELECT public.refresh_profile_privacy();
-- afterwards (it re-grants readable columns and rebuilds the view). A new
-- sensitive column must also be added to profile_private_columns().
--
-- Run this BEFORE uploading the matching frontend. Safe to run more than once.
-- Ends with a check (should return no rows).

CREATE OR REPLACE FUNCTION public.profile_private_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ARRAY[
    -- pay
    'basic_salary', 'allowances', 'salary_grade', 'net_pay_target',
    -- bank
    'bank_name', 'bank_branch', 'bank_account_number', 'bank_code', 'bank_branch_code', 'mpesa_number',
    -- statutory / tax numbers and settings
    'kra_pin', 'nssf_number', 'sha_number', 'nhif_number', 'national_id', 'id_number', 'passport_number',
    'tax_residency', 'tax_employment_category', 'disability_exemption_cert_no', 'disability_exemption_expiry',
    'mortgage_interest_monthly', 'post_retirement_medical_monthly',
    'insurance_premium_self_paid', 'insurance_relief_note',
    -- deductions
    'helb_account', 'helb_monthly_amount', 'sacco_contribution', 'sacco_loan_repayment',
    'medical_premium', 'supplementary_pension', 'salary_advance_monthly_recovery',
    -- biometrics
    'face_descriptor'
  ]::text[];
$$;

CREATE OR REPLACE FUNCTION public.profile_private_allowed(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_user_id = auth.uid()
      OR public.auth_has_role(ARRAY['hr_admin', 'super_admin', 'finance', 'ceo', 'auditor']);
$$;

CREATE OR REPLACE FUNCTION public.refresh_profile_privacy()
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_private text[] := public.profile_private_columns();
  v_public  text;
  v_cols    text;
BEGIN
  -- 1. Direct reads: non-sensitive columns only
  SELECT string_agg(format('%I', c.column_name), ', ' ORDER BY c.ordinal_position) INTO v_public
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'users_profile' AND NOT (c.column_name = ANY (v_private));

  EXECUTE 'REVOKE SELECT ON public.users_profile FROM authenticated';
  EXECUTE format('GRANT SELECT (%s) ON public.users_profile TO authenticated', v_public);

  -- 2. The view: every column, sensitive ones masked unless allowed
  SELECT string_agg(
           CASE WHEN c.column_name = ANY (v_private)
                THEN format('CASE WHEN public.profile_private_allowed(p.id) THEN p.%1$I END AS %1$I', c.column_name)
                ELSE format('p.%I', c.column_name) END,
           ', ' ORDER BY c.ordinal_position) INTO v_cols
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'users_profile';

  EXECUTE 'DROP VIEW IF EXISTS public.users_profile_safe';
  EXECUTE format('CREATE VIEW public.users_profile_safe WITH (security_barrier) AS SELECT %s FROM public.users_profile p', v_cols);
  EXECUTE 'REVOKE ALL ON public.users_profile_safe FROM PUBLIC, anon';
  EXECUTE 'GRANT SELECT ON public.users_profile_safe TO authenticated';
  EXECUTE 'COMMENT ON VIEW public.users_profile_safe IS ''Staff profiles; salary, bank, tax and face data only for yourself or HR/finance/CEO/auditors (098).''';
END;
$$;

SELECT public.refresh_profile_privacy();

-- ─── 3. Payroll views that exposed bank details and salary totals ──────────
DO $$
DECLARE v text;
BEGIN
  FOREACH v IN ARRAY ARRAY['v_ghost_worker_check', 'v_payroll_headcount'] LOOP
    IF to_regclass('public.' || v) IS NOT NULL AND to_regclass('public.' || v || '_all') IS NULL THEN
      EXECUTE format('ALTER VIEW public.%I RENAME TO %I', v, v || '_all');
    END IF;
    IF to_regclass('public.' || v || '_all') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', v || '_all');
      EXECUTE format('CREATE OR REPLACE VIEW public.%I WITH (security_barrier) AS SELECT * FROM public.%I '
                     'WHERE public.auth_has_role(ARRAY[''hr_admin'', ''super_admin'', ''finance'', ''ceo'', ''auditor''])', v, v || '_all');
      EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', v);
      EXECUTE format('GRANT SELECT ON public.%I TO authenticated', v);
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.refresh_profile_privacy() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.profile_private_allowed(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.profile_private_allowed(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- Check: any OTHER view that staff can read and that uses a sensitive profile
-- column. Should return no rows; if it lists any, send them to the developer.
SELECT DISTINCT u.view_name, u.column_name
FROM information_schema.view_column_usage u
WHERE u.table_schema = 'public' AND u.table_name = 'users_profile'
  AND u.column_name = ANY (public.profile_private_columns())
  AND u.view_name NOT IN ('users_profile_safe', 'v_ghost_worker_check_all', 'v_payroll_headcount_all')
  AND has_table_privilege('authenticated', format('public.%I', u.view_name), 'SELECT')
ORDER BY 1, 2;
