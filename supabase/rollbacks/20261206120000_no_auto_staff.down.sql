-- Undo 20261206120000_no_auto_staff.sql: new logins get a staff profile automatically again.

begin;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

commit;
