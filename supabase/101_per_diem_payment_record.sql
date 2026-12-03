-- 101: Record how per diem was paid (paper trail for Finance and audit)
--
-- Per diem paid through payroll is traced by the payroll run (per_diem_run_id).
-- Per diem Finance marked "paid separately" (cash, cheque, M-Pesa, bank
-- transfer) had no record of the payment. Now Finance records it:
--   away_per_diem_mark_paid(plan, method, reference, paid on, note)
-- Only Finance / super admin; only approved per diem that is paid separately;
-- a reference (voucher / cheque / M-Pesa code) is required. Correcting it later
-- is allowed and is kept in the audit log (100). The employee is told.
--
-- Safe to run more than once.

ALTER TABLE public.ooo_requests
  ADD COLUMN IF NOT EXISTS per_diem_paid_method text,
  ADD COLUMN IF NOT EXISTS per_diem_paid_ref    text,
  ADD COLUMN IF NOT EXISTS per_diem_paid_on     date,
  ADD COLUMN IF NOT EXISTS per_diem_paid_note   text,
  ADD COLUMN IF NOT EXISTS per_diem_paid_by     uuid,
  ADD COLUMN IF NOT EXISTS per_diem_paid_at     timestamptz;

ALTER TABLE public.ooo_requests DROP CONSTRAINT IF EXISTS ooo_requests_paid_method_check;
ALTER TABLE public.ooo_requests ADD CONSTRAINT ooo_requests_paid_method_check
  CHECK (per_diem_paid_method IS NULL OR per_diem_paid_method IN ('cash', 'cheque', 'mpesa', 'bank_transfer'));

CREATE OR REPLACE FUNCTION public.away_per_diem_mark_paid(
  p_id      uuid,
  p_method  text,
  p_ref     text,
  p_paid_on date,
  p_note    text DEFAULT NULL)
RETURNS public.ooo_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r ooo_requests%ROWTYPE;
BEGIN
  IF NOT public.auth_has_role(ARRAY['finance', 'super_admin']) THEN
    RAISE EXCEPTION 'Only Finance records per diem payments';
  END IF;
  SELECT * INTO r FROM ooo_requests WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Away plan not found'; END IF;
  IF r.user_id = auth.uid() THEN RAISE EXCEPTION 'Another Finance person must record your own per diem'; END IF;
  IF r.per_diem_status <> 'approved' OR r.per_diem_days * r.per_diem_rate <= 0 THEN
    RAISE EXCEPTION 'This plan has no approved per diem';
  END IF;
  IF r.per_diem_via_payroll THEN
    RAISE EXCEPTION 'This per diem is paid through payroll; the payroll run is its record';
  END IF;
  IF p_method NOT IN ('cash', 'cheque', 'mpesa', 'bank_transfer') THEN
    RAISE EXCEPTION 'Choose how it was paid: cash, cheque, M-Pesa or bank transfer';
  END IF;
  IF length(coalesce(trim(p_ref), '')) < 3 THEN
    RAISE EXCEPTION 'Give the payment reference (voucher, cheque or M-Pesa code)';
  END IF;
  IF p_paid_on IS NULL OR p_paid_on > (now() AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'Give the date it was paid (not in the future)';
  END IF;

  UPDATE ooo_requests SET
    per_diem_paid_method = p_method, per_diem_paid_ref = upper(trim(p_ref)), per_diem_paid_on = p_paid_on,
    per_diem_paid_note = nullif(trim(p_note), ''), per_diem_paid_by = auth.uid(), per_diem_paid_at = now()
  WHERE id = p_id RETURNING * INTO r;

  INSERT INTO notifications (user_id, title, message, type, is_read)
  VALUES (r.user_id, 'Per diem paid',
          'Per diem of KES ' || to_char(r.per_diem_days * r.per_diem_rate, 'FM999,999,990.00') || ' for '
            || coalesce(r.destination, 'your away plan') || ' (' || to_char(r.start_date, 'DD Mon YYYY') || ') was paid by '
            || replace(p_method, '_', ' ') || ' on ' || to_char(p_paid_on, 'DD Mon YYYY') || ', reference ' || upper(trim(p_ref)) || '.',
          'payroll', false);
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.away_per_diem_mark_paid(uuid, text, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.away_per_diem_mark_paid(uuid, text, text, date, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
