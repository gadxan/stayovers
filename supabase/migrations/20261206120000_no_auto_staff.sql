-- Stayover Mikocheni — new logins no longer become staff on their own.
-- Reverse with: supabase/rollbacks/20261206120000_no_auto_staff.down.sql
--
-- Before: every new login (any sign-up) got a "staff" profile automatically, so if public
-- sign-ups were ever switched on, a stranger could read every booking and guest ID.
-- After: only the owner's Team page (the team-admin server function) creates profiles.
-- A login without a profile sees nothing (every rule checks is_member()) and the app
-- tells them to ask the owner. Existing people keep their profiles; no records change.

begin;

drop trigger if exists on_auth_user_created on auth.users;

commit;
