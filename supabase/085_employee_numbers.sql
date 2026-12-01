-- Migration 085: FKF employee numbers — stop "EMP…" numbers, fix existing ones,
-- and let HR correct an employee number
-- ─────────────────────────────────────────────────────────────────────────────
-- Why "EMP769960" happened: 054 renamed EMP… numbers to FKF… and the repo's
-- create_user_admin.sql was changed to generate FKF, but the LIVE function
-- (probe: md5 6c0a2a53…, differs from the repo) was never re-applied, so staff
-- added through User Management since then got 'EMP' + 6 digits.
--
-- 1. rename_employee_number(old, new): changes the number on the profile AND
--    on every other table that keeps a copy (payroll lines, attendance, OOO,
--    exit requests, staff-card lookup, …), found automatically.
-- 2. set_employee_number(user, new): HR admin / super admin only, audited.
-- 3. Trigger: a new profile given an 'EMP' + digits number gets an FKF number,
--    whatever version of create_user_admin is live.
-- 4. Back-fill: existing EMP + digits numbers become FKF + the same digits
--    (e.g. EMP769960 → FKF769960), or a fresh FKF number if that one is taken.
-- 5. Staff-card lookup: a number change now removes the card under the old
--    number (it used to linger and still verify).
-- Safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

-- Old card rows left behind by earlier renames (no profile has that number any more)
DELETE FROM public.staff_card_lookup c
WHERE NOT EXISTS (SELECT 1 FROM public.users_profile p WHERE p.employee_id = c.employee_id);

-- A free FKF number: the preferred one if unused, else a random 6-digit one
CREATE OR REPLACE FUNCTION public.next_free_fkf_number(p_preferred text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v text := p_preferred;
BEGIN
  WHILE v IS NULL OR EXISTS (SELECT 1 FROM users_profile WHERE employee_id = v) LOOP
    v := 'FKF' || lpad((floor(random() * 1000000))::int::text, 6, '0');
  END LOOP;
  RETURN v;
END;
$$;

-- Staff-card lookup (069) is kept in step by a trigger on users_profile. On a
-- number change it inserted a card under the NEW number but left the OLD one,
-- so an old card number kept verifying. Now the old card is removed.
CREATE OR REPLACE FUNCTION public.sync_staff_card_lookup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM staff_card_lookup WHERE employee_id = OLD.employee_id;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.employee_id IS DISTINCT FROM NEW.employee_id THEN
    DELETE FROM staff_card_lookup WHERE employee_id = OLD.employee_id;
  END IF;

  INSERT INTO staff_card_lookup (
    employee_id, first_name, last_name, role, job_title,
    profile_photo_url, is_active, updated_at
  )
  SELECT
    NEW.employee_id, NEW.first_name, NEW.last_name, NEW.role, NEW.job_title,
    NEW.profile_photo_url, NEW.is_active, NOW()
  ON CONFLICT (employee_id) DO UPDATE SET
    first_name        = EXCLUDED.first_name,
    last_name         = EXCLUDED.last_name,
    role              = EXCLUDED.role,
    job_title         = EXCLUDED.job_title,
    profile_photo_url = EXCLUDED.profile_photo_url,
    is_active         = EXCLUDED.is_active,
    updated_at        = NOW();

  RETURN NEW;
END;
$$;

-- Internal: rename everywhere. No permission check — callers do that.
CREATE OR REPLACE FUNCTION public.rename_employee_number(p_old text, p_new text)
RETURNS integer   -- rows changed outside users_profile
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t record;
  n integer;
  total integer := 0;
BEGIN
  IF p_old IS NULL OR p_new IS NULL OR p_old = p_new THEN RETURN 0; END IF;
  IF EXISTS (SELECT 1 FROM users_profile WHERE employee_id = p_new) THEN
    RAISE EXCEPTION 'Employee number % is already in use', p_new;
  END IF;

  UPDATE users_profile SET employee_id = p_new WHERE employee_id = p_old;

  -- Every other table in public with a text employee_id column (copies/snapshots)
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'employee_id'
      AND c.data_type IN ('text', 'character varying')
      AND c.table_name NOT IN ('users_profile', 'staff_card_lookup')  -- card: kept by its trigger
  LOOP
    EXECUTE format('UPDATE public.%I SET employee_id = $1 WHERE employee_id = $2', t.table_name)
      USING p_new, p_old;
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;
  END LOOP;
  RETURN total;
END;
$$;

REVOKE ALL ON FUNCTION public.next_free_fkf_number(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rename_employee_number(text, text) FROM PUBLIC, anon, authenticated;

-- HR: correct an employee's number (shown in User Management)
CREATE OR REPLACE FUNCTION public.set_employee_number(p_user_id uuid, p_new text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old text;
  v_new text := upper(trim(p_new));
BEGIN
  IF NOT public.auth_has_role(ARRAY['hr_admin','super_admin']) THEN
    RAISE EXCEPTION 'Only HR admin or super admin can change an employee number';
  END IF;
  IF v_new !~ '^[A-Z0-9][A-Z0-9/-]{2,19}$' THEN
    RAISE EXCEPTION 'Employee number must be 3–20 letters, digits, / or - (e.g. FKF769960)';
  END IF;

  SELECT employee_id INTO v_old FROM users_profile WHERE id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
  IF v_old = v_new THEN RETURN v_new; END IF;

  PERFORM public.rename_employee_number(v_old, v_new);
  RETURN v_new;
END;
$$;

REVOKE ALL ON FUNCTION public.set_employee_number(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_employee_number(uuid, text) TO authenticated;

-- New profiles: never keep an EMP + digits number
CREATE OR REPLACE FUNCTION public.fkf_employee_number_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.employee_id ~ '^EMP[0-9]+$' THEN
    NEW.employee_id := public.next_free_fkf_number('FKF' || substring(NEW.employee_id FROM 4));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aa_fkf_employee_number ON public.users_profile;
CREATE TRIGGER aa_fkf_employee_number
  BEFORE INSERT ON public.users_profile
  FOR EACH ROW EXECUTE FUNCTION public.fkf_employee_number_on_insert();

-- Back-fill existing EMP + digits numbers (EMP-ADMIN-001 style test numbers are left alone)
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT employee_id FROM public.users_profile WHERE employee_id ~ '^EMP[0-9]+$' LOOP
    PERFORM public.rename_employee_number(
      p.employee_id, public.next_free_fkf_number('FKF' || substring(p.employee_id FROM 4)));
  END LOOP;
END $$;

-- Result: anything still on an EMP number, and Elisha Simiyu Mayeku's number now
SELECT employee_id, first_name, last_name
FROM public.users_profile
WHERE employee_id LIKE 'EMP%' OR (first_name || ' ' || last_name) ILIKE '%mayeku%';
