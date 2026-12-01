-- Migration 086: Consultants paid with withholding tax (not payroll)
-- ─────────────────────────────────────────────────────────────────────────────
-- Consultants (e.g. the three on the payroll workbook's WHT tab) are paid a fee
-- with withholding tax (WHT) deducted, not salary with PAYE/NSSF/SHIF/AHL.
--
--   consultants            register: KRA PIN, residency, service type, WHT
--                          rate, monthly fee, bank details; optional link to a
--                          staff login (the linked profile is taken off payroll)
--   consultant_payments    one fee payment: invoice, fee, VAT, WHT, net.
--                          WHT and net are computed here, not by the browser.
--   Workflow (functions only): draft → approved (Finance / super admin, not the
--   preparer) → paid → WHT remitted (KRA payment reference).
--
-- WHT rates (Income Tax Act, Third Schedule; KRA): residents 5% management,
-- professional, consultancy and training fees, 3% contractual fees;
-- non-residents 20% (treaty rates may be lower — the rate is editable).
-- ─────────────────────────────────────────────────────────────────────────────

-- Staff logins can be marked as consultants
ALTER TABLE public.users_profile DROP CONSTRAINT IF EXISTS users_profile_employment_type_check;
ALTER TABLE public.users_profile ADD CONSTRAINT users_profile_employment_type_check
  CHECK (employment_type IN ('permanent','contract','casual','intern','consultant'));

-- ─── Register ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.consultants (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  kra_pin             text,
  id_number           text,
  email               text,
  phone               text,
  residency           text NOT NULL DEFAULT 'resident' CHECK (residency IN ('resident','non_resident')),
  service_type        text NOT NULL DEFAULT 'professional'
                        CHECK (service_type IN ('professional','management','consultancy','training','contractual','other')),
  wht_rate            numeric(5,4) NOT NULL DEFAULT 0.05 CHECK (wht_rate >= 0 AND wht_rate <= 1),
  monthly_fee         numeric(12,2) CHECK (monthly_fee IS NULL OR monthly_fee >= 0),
  department_id       uuid REFERENCES public.departments(id) ON DELETE SET NULL,
  role_description    text,
  bank_name           text,
  bank_branch         text,
  bank_account_number text,
  user_id             uuid UNIQUE REFERENCES public.users_profile(id) ON DELETE SET NULL,
  contract_start      date,
  contract_end        date,
  is_active           boolean NOT NULL DEFAULT true,
  notes               text,
  created_by          uuid REFERENCES public.users_profile(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consultant_contract_dates CHECK (contract_end IS NULL OR contract_start IS NULL OR contract_end >= contract_start)
);
CREATE UNIQUE INDEX IF NOT EXISTS consultants_kra_pin_key ON public.consultants (upper(kra_pin)) WHERE kra_pin IS NOT NULL;

-- A linked staff login is a consultant: never on a payroll run
CREATE OR REPLACE FUNCTION public.consultant_link_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  IF NEW.user_id IS NOT NULL THEN
    UPDATE users_profile SET employment_type = 'consultant', payroll_active = false
    WHERE id = NEW.user_id AND (employment_type IS DISTINCT FROM 'consultant' OR payroll_active);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS consultant_link_profile ON public.consultants;
CREATE TRIGGER consultant_link_profile BEFORE INSERT OR UPDATE ON public.consultants
  FOR EACH ROW EXECUTE FUNCTION public.consultant_link_profile();

-- ─── Payments ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.consultant_payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  consultant_id      uuid NOT NULL REFERENCES public.consultants(id) ON DELETE RESTRICT,
  pay_period_year    integer NOT NULL CHECK (pay_period_year BETWEEN 2020 AND 2100),
  pay_period_month   integer NOT NULL CHECK (pay_period_month BETWEEN 1 AND 12),
  description        text NOT NULL DEFAULT 'Consultancy fee',
  invoice_number     text,
  invoice_date       date,
  fee_amount         numeric(12,2) NOT NULL CHECK (fee_amount > 0),   -- before VAT
  vat_amount         numeric(12,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  wht_rate           numeric(5,4) NOT NULL CHECK (wht_rate >= 0 AND wht_rate <= 1),
  wht_amount         numeric(12,2) NOT NULL DEFAULT 0,                -- computed
  net_payable        numeric(12,2) NOT NULL DEFAULT 0,                -- computed
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','paid','cancelled')),
  prepared_by        uuid REFERENCES public.users_profile(id) ON DELETE SET NULL,
  prepared_at        timestamptz NOT NULL DEFAULT now(),
  approved_by        uuid REFERENCES public.users_profile(id) ON DELETE SET NULL,
  approved_at        timestamptz,
  paid_by            uuid REFERENCES public.users_profile(id) ON DELETE SET NULL,
  paid_at            timestamptz,
  payment_reference  text,
  wht_remitted_at    timestamptz,
  wht_prn            text,          -- KRA payment registration number
  wht_certificate_no text,
  notes              text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consultant_payments_period ON public.consultant_payments (pay_period_year, pay_period_month);
CREATE INDEX IF NOT EXISTS consultant_payments_consultant ON public.consultant_payments (consultant_id);

-- WHT on the fee (not on VAT); net = fee + VAT − WHT. Approved/paid payments
-- cannot be edited, and status moves only through the workflow functions.
CREATE OR REPLACE FUNCTION public.consultant_payment_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE v_workflow boolean := coalesce(current_setting('app.consultant_workflow', true), '') = 'on';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT v_workflow THEN
      RAISE EXCEPTION 'Use Approve / Mark paid / Cancel to change a payment''s status';
    END IF;
    IF OLD.status <> 'draft' AND NOT v_workflow AND (
         NEW.fee_amount, NEW.vat_amount, NEW.wht_rate, NEW.consultant_id, NEW.pay_period_year, NEW.pay_period_month,
         NEW.invoice_number, NEW.description)
       IS DISTINCT FROM (
         OLD.fee_amount, OLD.vat_amount, OLD.wht_rate, OLD.consultant_id, OLD.pay_period_year, OLD.pay_period_month,
         OLD.invoice_number, OLD.description) THEN
      RAISE EXCEPTION 'This payment is % and can no longer be edited', OLD.status;
    END IF;
  ELSIF NEW.status <> 'draft' AND NOT v_workflow THEN
    RAISE EXCEPTION 'New payments start as draft';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.prepared_by := coalesce(NEW.prepared_by, auth.uid());
    NEW.prepared_at := now();
  END IF;
  NEW.wht_amount  := round(NEW.fee_amount * NEW.wht_rate, 2);
  NEW.net_payable := NEW.fee_amount + NEW.vat_amount - NEW.wht_amount;
  NEW.updated_at  := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS consultant_payment_guard ON public.consultant_payments;
CREATE TRIGGER consultant_payment_guard BEFORE INSERT OR UPDATE ON public.consultant_payments
  FOR EACH ROW EXECUTE FUNCTION public.consultant_payment_guard();

-- ─── Workflow ────────────────────────────────────────────────────────────────
-- p_action: 'approve' | 'paid' | 'wht_remitted' | 'cancel'
CREATE OR REPLACE FUNCTION public.consultant_payment_action(
  p_id uuid, p_action text, p_reference text DEFAULT NULL)
RETURNS public.consultant_payments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  p consultant_payments%ROWTYPE;
  v_super boolean := public.auth_has_role(ARRAY['super_admin']);
BEGIN
  SELECT * INTO p FROM consultant_payments WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found'; END IF;
  PERFORM set_config('app.consultant_workflow', 'on', true);

  IF p_action = 'approve' THEN
    IF NOT public.auth_has_role(ARRAY['finance','super_admin']) THEN
      RAISE EXCEPTION 'Only Finance (or super admin) can approve consultant payments';
    END IF;
    IF p.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft payment can be approved (this one is %)', p.status; END IF;
    IF p.prepared_by = auth.uid() AND NOT v_super THEN
      RAISE EXCEPTION 'The person who prepared a payment cannot also approve it';
    END IF;
    UPDATE consultant_payments SET status = 'approved', approved_by = auth.uid(), approved_at = now()
    WHERE id = p_id RETURNING * INTO p;

  ELSIF p_action = 'paid' THEN
    IF NOT public.auth_has_role(ARRAY['finance','hr_admin','super_admin']) THEN
      RAISE EXCEPTION 'Only Finance, HR admin or super admin can mark a payment as paid';
    END IF;
    IF p.status <> 'approved' THEN RAISE EXCEPTION 'Only an approved payment can be marked paid (this one is %)', p.status; END IF;
    UPDATE consultant_payments SET status = 'paid', paid_by = auth.uid(), paid_at = now(),
      payment_reference = nullif(trim(p_reference), '')
    WHERE id = p_id RETURNING * INTO p;

  ELSIF p_action = 'wht_remitted' THEN
    IF NOT public.auth_has_role(ARRAY['finance','hr_admin','super_admin']) THEN
      RAISE EXCEPTION 'Only Finance, HR admin or super admin can record WHT remittance';
    END IF;
    IF p.status <> 'paid' THEN RAISE EXCEPTION 'Record WHT remittance after the payment is made'; END IF;
    IF coalesce(trim(p_reference), '') = '' THEN RAISE EXCEPTION 'Enter the KRA payment reference (PRN)'; END IF;
    UPDATE consultant_payments SET wht_remitted_at = now(), wht_prn = trim(p_reference)
    WHERE id = p_id RETURNING * INTO p;

  ELSIF p_action = 'cancel' THEN
    IF NOT public.auth_has_role(ARRAY['finance','hr_admin','super_admin']) THEN
      RAISE EXCEPTION 'Only Finance, HR admin or super admin can cancel a payment';
    END IF;
    IF p.status NOT IN ('draft','approved') THEN RAISE EXCEPTION 'A % payment cannot be cancelled', p.status; END IF;
    UPDATE consultant_payments SET status = 'cancelled', notes = concat_ws(' · ', notes, nullif(trim(p_reference), ''))
    WHERE id = p_id RETURNING * INTO p;

  ELSE
    RAISE EXCEPTION 'Unknown action %', p_action;
  END IF;

  PERFORM set_config('app.consultant_workflow', '', true);
  RETURN p;
END;
$$;

-- ─── Access ──────────────────────────────────────────────────────────────────
ALTER TABLE public.consultants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consultant_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.consultants, public.consultant_payments FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.consultants, public.consultant_payments TO authenticated;
REVOKE DELETE ON public.consultants, public.consultant_payments FROM authenticated;  -- deactivate / cancel instead

DROP POLICY IF EXISTS consultants_read ON public.consultants;
CREATE POLICY consultants_read ON public.consultants FOR SELECT TO authenticated
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin','finance','ceo','auditor']));
DROP POLICY IF EXISTS consultants_write ON public.consultants;
CREATE POLICY consultants_write ON public.consultants FOR INSERT TO authenticated
  WITH CHECK (public.auth_has_role(ARRAY['hr_admin','super_admin','finance']));
DROP POLICY IF EXISTS consultants_update ON public.consultants;
CREATE POLICY consultants_update ON public.consultants FOR UPDATE TO authenticated
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin','finance']));

DROP POLICY IF EXISTS consultant_payments_read ON public.consultant_payments;
CREATE POLICY consultant_payments_read ON public.consultant_payments FOR SELECT TO authenticated
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin','finance','ceo','auditor']));
DROP POLICY IF EXISTS consultant_payments_write ON public.consultant_payments;
CREATE POLICY consultant_payments_write ON public.consultant_payments FOR INSERT TO authenticated
  WITH CHECK (public.auth_has_role(ARRAY['hr_admin','super_admin','finance']));
DROP POLICY IF EXISTS consultant_payments_update ON public.consultant_payments;
CREATE POLICY consultant_payments_update ON public.consultant_payments FOR UPDATE TO authenticated
  USING (public.auth_has_role(ARRAY['hr_admin','super_admin','finance']));

REVOKE ALL ON FUNCTION public.consultant_payment_action(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consultant_payment_action(uuid, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.consultant_link_profile() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
