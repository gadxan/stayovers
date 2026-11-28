-- Stayover Mikocheni — a third role, "manager".
-- Reverse with: supabase/rollbacks/20261128120000_manager_role.down.sql
--
-- manager  sees and does everything an owner does (overview, profit & loss, all expenses,
--          recurring costs, export, delete/restore, History) EXCEPT managing the team:
--          no Team page, can't add people, change roles, reset passwords or remove anyone.
--
-- Only rules change here; no records are touched. Team management stays owner-only in the
-- team-admin server function and in the "profiles: owner updates" rule, which are unchanged.

begin;

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check check (role in ('owner', 'manager', 'staff'));

-- owner or manager: may see the money side of the business
create or replace function public.sees_money()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('owner', 'manager'));
$$;
revoke execute on function public.sees_money() from public, anon;
grant execute on function public.sees_money() to authenticated;

-- names of team members (shown in History); changing them stays owner-only
drop policy if exists "profiles: read own or owner" on public.profiles;
drop policy if exists "profiles: read own or manager" on public.profiles;
create policy "profiles: read own or manager" on public.profiles
  for select to authenticated using (id = auth.uid() or public.sees_money());

-- money in and out
drop policy if exists "transactions: owner or own read" on public.transactions;
drop policy if exists "transactions: members add own" on public.transactions;
drop policy if exists "transactions: owner or own edit" on public.transactions;
create policy "transactions: owner or own read" on public.transactions
  for select to authenticated using (public.sees_money() or created_by = auth.uid());
create policy "transactions: members add own" on public.transactions
  for insert to authenticated with check (public.is_member() and (public.sees_money() or created_by = auth.uid()));
create policy "transactions: owner or own edit" on public.transactions
  for update to authenticated using (public.sees_money() or created_by = auth.uid())
  with check (public.sees_money() or created_by = auth.uid());

-- recurring costs
drop policy if exists "recurring: owner reads" on public.recurring;
drop policy if exists "recurring: owner adds" on public.recurring;
drop policy if exists "recurring: owner edits" on public.recurring;
create policy "recurring: owner reads" on public.recurring for select to authenticated using (public.sees_money());
create policy "recurring: owner adds" on public.recurring for insert to authenticated with check (public.sees_money());
create policy "recurring: owner edits" on public.recurring for update to authenticated using (public.sees_money()) with check (public.sees_money());

-- History tab: recently deleted ID photos and the change log
drop policy if exists "file_trash: owner reads" on public.file_trash;
create policy "file_trash: owner reads" on public.file_trash for select to authenticated using (public.sees_money());
drop policy if exists "audit_log: owner reads" on public.audit_log;
create policy "audit_log: owner reads" on public.audit_log for select to authenticated using (public.sees_money());

-- delete / restore bookings and recurring costs
create or replace function public.guard_soft_delete()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.deleted_at is distinct from old.deleted_at then
    if auth.uid() is not null and tg_table_name in ('bookings', 'recurring') and not public.sees_money() then
      raise exception 'Only owners and managers can delete or restore this.' using errcode = '42501';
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

commit;
