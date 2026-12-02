-- READ-ONLY: who has super admin or HR admin access, and whether each login
-- works (confirmed, not banned, when last used). Changes nothing.
-- Passwords are stored only as one-way hashes, so they cannot be shown.
-- Run in the Supabase SQL editor.
SELECT
  p.first_name || ' ' || p.last_name                      AS name,
  p.employee_id,
  coalesce(u.email, p.email)                              AS login_email,
  p.role,
  p.secondary_role,
  coalesce(p.is_active, true)                             AS profile_active,
  u.id IS NOT NULL                                        AS has_login,
  u.email_confirmed_at IS NOT NULL                        AS email_confirmed,
  (u.banned_until IS NOT NULL AND u.banned_until > now()) AS banned,
  u.last_sign_in_at AT TIME ZONE 'Africa/Nairobi'         AS last_sign_in_nairobi,
  u.created_at AT TIME ZONE 'Africa/Nairobi'              AS login_created_nairobi
FROM users_profile p
LEFT JOIN auth.users u ON u.id = p.id
WHERE 'super_admin' IN (p.role, p.secondary_role)
   OR 'hr_admin'    IN (p.role, p.secondary_role)
ORDER BY ('super_admin' IN (p.role, p.secondary_role)) DESC, name;
