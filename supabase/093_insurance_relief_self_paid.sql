-- 093: Insurance relief for premiums the employee pays themselves
--
-- Until now the only field was medical_premium, which both gives insurance
-- relief AND is deducted from net pay (cover FKF pays the insurer for).
-- Life / education / health policies the employee pays directly (e.g. by
-- direct debit from their own bank) qualify for the same relief when they give
-- HR the insurer's eligibility certificate, but must not be deducted again.
--
-- Relief = 15% of (medical_premium + insurance_premium_self_paid), capped at
-- KES 5,000 a month (insurance_relief_cap_monthly), residents only, not on
-- secondary employment. HR-only (072's column guard).
--
-- Safe to run more than once.

ALTER TABLE public.users_profile
  ADD COLUMN IF NOT EXISTS insurance_premium_self_paid numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS insurance_relief_note       text;

ALTER TABLE public.users_profile DROP CONSTRAINT IF EXISTS chk_insurance_premium_self_paid;
ALTER TABLE public.users_profile ADD CONSTRAINT chk_insurance_premium_self_paid
  CHECK (insurance_premium_self_paid >= 0);

COMMENT ON COLUMN public.users_profile.insurance_premium_self_paid IS
  'Monthly premiums the employee pays directly on qualifying policies (certificate on file). Gives insurance relief only; not deducted from pay.';
COMMENT ON COLUMN public.users_profile.insurance_relief_note IS
  'Policies behind insurance_premium_self_paid: insurer, policy numbers, certificate serials, maturity dates.';

NOTIFY pgrst, 'reload schema';
