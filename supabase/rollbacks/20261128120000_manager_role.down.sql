-- Undo 20261128120000_manager_role.sql: back to two roles (owner, staff).
-- Anyone who is a manager becomes staff first (they keep their login and everything they recorded).

begin;

update public.profiles set role = 'staff' where role = 'manager';

drop policy if exists "profiles: read own or manager" on public.profiles;
drop policy if exists "profiles: read own or owner" on public.profiles;
create policy "profiles: read own or owner" on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_owner());

drop policy if exists "transactions: owner or own read" on public.transactions;
drop policy if exists "transactions: members add own" on public.transactions;
drop policy if exists "transactions: owner or own edit" on public.transactions;
create policy "transactions: owner or own read" on public.transactions
  for select to authenticated using (public.is_owner() or created_by = auth.uid());
create policy "transactions: members add own" on public.transactions
  for insert to authenticated with check (public.is_member() and (public.is_owner() or created_by = auth.uid()));
create policy "transactions: owner or own edit" on public.transactions
  for update to authenticated using (public.is_owner() or created_by = auth.uid())
  with check (public.is_owner() or created_by = auth.uid());

drop policy if exists "recurring: owner reads" on public.recurring;
drop policy if exists "recurring: owner adds" on public.recurring;
drop policy if exists "recurring: owner edits" on public.recurring;
create policy "recurring: owner reads" on public.recurring for select to authenticated using (public.is_owner());
create policy "recurring: owner adds" on public.recurring for insert to authenticated with check (public.is_owner());
create policy "recurring: owner edits" on public.recurring for update to authenticated using (public.is_owner()) with check (public.is_owner());

drop policy if exists "file_trash: owner reads" on public.file_trash;
create policy "file_trash: owner reads" on public.file_trash for select to authenticated using (public.is_owner());
drop policy if exists "audit_log: owner reads" on public.audit_log;
create policy "audit_log: owner reads" on public.audit_log for select to authenticated using (public.is_owner());

create or replace function public.guard_soft_delete()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.deleted_at is distinct from old.deleted_at then
    if auth.uid() is not null and tg_table_name in ('bookings', 'recurring') and not public.is_owner() then
      raise exception 'Only owners can delete or restore this.' using errcode = '42501';
    end if;
    if old.deleted_at is null and new.deleted_at is not null then
      new.deleted_at := now();
      new.deleted_by := auth.uid();
    elsif new.deleted_at is null then
      new.deleted_by := null;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.guard_soft_delete() from public, anon, authenticated;

drop function if exists public.sees_money();

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('owner', 'staff'));

commit;
