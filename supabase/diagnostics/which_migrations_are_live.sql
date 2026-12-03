-- READ-ONLY: which of migrations 080–103 are live on this database. Changes nothing.
-- Each row tests one thing that migration creates. Run the missing ones IN ORDER.
SELECT m.migration, CASE WHEN m.live THEN 'yes' ELSE '— NOT RUN' END AS live, m.what
FROM (VALUES
  ('080', to_regprocedure('public.create_user_unguarded(text,text,text,text,text,text,uuid)') IS NOT NULL
          OR EXISTS (SELECT 1 FROM pg_proc WHERE proname LIKE '%unguarded' AND array_to_string(proconfig, ',') LIKE '%extensions%'),
          'admin functions search path (create users)'),
  ('081', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'payroll_lines' AND column_name = 'sacco_contribution'), 'payroll deduction columns'),
  ('082', to_regclass('public.payroll_run_exclusions') IS NOT NULL, 'remove employee from run'),
  ('083', true, 'staff card website (data only)'),
  ('084', to_regprocedure('public.get_payroll_attendance(integer,integer)') IS NOT NULL, 'payroll uses attendance'),
  ('085', to_regprocedure('public.set_employee_number(uuid,text)') IS NOT NULL, 'employee numbers'),
  ('086', to_regclass('public.consultants') IS NOT NULL, 'consultants & WHT'),
  ('087', to_regprocedure('public.attendance_declare_finish(uuid,timestamptz,text)') IS NOT NULL, 'server decides sign-in'),
  ('088', to_regclass('public.attendance_sessions') IS NOT NULL, 'office / field / remote sessions'),
  ('089', to_regprocedure('public.attendance_review_routing()') IS NOT NULL, 'HR steps in for HOD'),
  ('090', to_regprocedure('public.away_plans_to_decide()') IS NOT NULL, 'away plans'),
  ('091', to_regclass('public.per_diem_rates') IS NOT NULL, 'per diem set by HR'),
  ('092', to_regprocedure('public.whos_where(date)') IS NOT NULL, 'who''s where'),
  ('093', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users_profile' AND column_name = 'insurance_premium_self_paid'), 'insurance relief (self-paid)'),
  ('094', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'attendance_no_self_edit'), 'sign-in cannot be bypassed'),
  ('095', EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'attendance_sign_in' AND prosrc LIKE '%095%'), 'keep pre-session day'),
  ('096', to_regprocedure('public.attendance_correct_day(uuid,timestamptz,timestamptz,text,text)') IS NOT NULL, 'HR corrections change hours'),
  ('097', to_regprocedure('public.attendance_presence_ping(numeric,numeric,numeric)') IS NOT NULL, 'left the office detection'),
  ('098', to_regclass('public.users_profile_safe') IS NOT NULL, 'salary / bank privacy'),
  ('099', to_regprocedure('public.payroll_return_to_draft(uuid,text)') IS NOT NULL, 'payroll back to draft'),
  ('100', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'audit_logs' AND column_name = 'actor_id'), 'audit records who made each change'),
  ('101', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ooo_requests' AND column_name = 'per_diem_paid_ref'), 'per diem payment record'),
  ('102', to_regprocedure('public.payroll_run_action(uuid,text,text)') IS NOT NULL, 'payroll approvals (Finance / CEO)'),
  ('103', to_regprocedure('public.claim_payroll_overtime(uuid)') IS NOT NULL, 'overtime into payroll')
) AS m(migration, live, what)
ORDER BY m.migration;
