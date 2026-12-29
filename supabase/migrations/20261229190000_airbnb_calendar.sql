-- Airbnb's calendar and ours block each other's dates.
-- Reverse with: supabase/rollbacks/20261229190000_airbnb_calendar.down.sql
--
-- What changes (no existing record is altered):
--  * airbnb_links    one row per home: Airbnb's private calendar link, the secret part of our own link, and when it was last read.
--                    Nobody can read it through the app; owner and managers set it and see its state through functions.
--  * airbnb_stays    what Airbnb's calendar shows: dates only. The team reads it, only the server writes it.
--                    "stay" is a reservation, "block" is a night that is closed on Airbnb.
--  * booked_ranges() also counts those dates, so the guest site cannot sell them.
--  * A booking entered by hand with source "airbnb" is matched to its Airbnb stay, so it does not show twice.
-- Nothing here ever changes or deletes a booking: when Airbnb no longer shows a stay, the app asks.
begin;

create table public.airbnb_links (
  unit text primary key check (unit in ('bottom', 'top')),
  url text check (char_length(url) <= 500),
  token text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  checked_at timestamptz,   -- last time we asked
  ok_at timestamptz,        -- last time Airbnb gave a good calendar
  error text,
  read_at timestamptz       -- last time somebody (Airbnb) read our calendar
);
insert into public.airbnb_links (unit) values ('bottom'), ('top');

create table public.airbnb_stays (
  id uuid primary key default gen_random_uuid(),
  unit text not null references public.airbnb_links(unit),
  uid text not null,
  kind text not null check (kind in ('stay', 'block')),
  check_in date not null,
  check_out date not null,
  code text,                -- Airbnb's reservation code, when it gives one
  booking_id text,          -- the booking with the guest's details
  kept text,                -- a difference that the team has seen and wants to keep: 'gone', or Airbnb's dates
  missing_since timestamptz,
  gone_at timestamptz,      -- Airbnb no longer shows it (seen in two checks)
  created_at timestamptz not null default now(),
  unique (unit, uid),
  check (check_out > check_in)
);

alter table public.airbnb_links enable row level security;
alter table public.airbnb_stays enable row level security;
revoke all on public.airbnb_links, public.airbnb_stays from public, anon, authenticated;
grant select on public.airbnb_stays to authenticated;
create policy "airbnb_stays: members read" on public.airbnb_stays for select to authenticated using (public.is_member());

-- a booking's dates, when both are real dates
create or replace function public.booking_dates(d jsonb)
returns daterange language sql immutable set search_path = public as $$
  select case when d->>'checkIn' ~ '^\d{4}-\d{2}-\d{2}$' and d->>'checkOut' ~ '^\d{4}-\d{2}-\d{2}$'
    then case when d->>'checkIn' < d->>'checkOut' then daterange((d->>'checkIn')::date, (d->>'checkOut')::date) end end;
$$;

create or replace function public.booked_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select s.u, s.i::date, s.o::date
  from (select data->>'unit' u, data->>'checkIn' i, data->>'checkOut' o
        from public.bookings where deleted_at is null offset 0) s
  where s.u in ('bottom', 'top')
    and case when s.i ~ '^\d{4}-\d{2}-\d{2}$' and s.o ~ '^\d{4}-\d{2}-\d{2}$' then s.i < s.o else false end
  union all
  select a.unit, a.check_in, a.check_out from public.airbnb_stays a where a.gone_at is null;
$$;

-- Pairs each Airbnb stay with the booking that somebody entered for it: same home, source Airbnb, dates that overlap.
create or replace function public.airbnb_match()
returns void language plpgsql security definer set search_path = public as $$
declare
  s record;
  b text;
begin
  perform pg_advisory_xact_lock(hashtext('airbnb'));
  update public.airbnb_stays a set booking_id = null, kept = null where a.booking_id is not null and not exists (
    select 1 from public.bookings k where k.id = a.booking_id and k.deleted_at is null and k.data->>'unit' = a.unit and k.data->>'source' = 'airbnb'
      and (a.gone_at is not null or coalesce(public.booking_dates(k.data) && daterange(a.check_in, a.check_out), false)));
  for s in select * from public.airbnb_stays a where a.kind = 'stay' and a.gone_at is null and a.booking_id is null order by a.missing_since is not null, a.check_in loop
    select k.id into b from public.bookings k
      where k.deleted_at is null and k.data->>'unit' = s.unit and k.data->>'source' = 'airbnb'
        and coalesce(public.booking_dates(k.data) && daterange(s.check_in, s.check_out), false)
        and not exists (select 1 from public.airbnb_stays o where o.booking_id = k.id and o.gone_at is null and o.missing_since is null)
      order by (k.data->>'checkIn' = s.check_in::text) and (k.data->>'checkOut' = s.check_out::text) desc,
        upper(public.booking_dates(k.data) * daterange(s.check_in, s.check_out)) - lower(public.booking_dates(k.data) * daterange(s.check_in, s.check_out)) desc
      limit 1;
    if b is not null then
      update public.airbnb_stays set booking_id = null, kept = null where booking_id = b;
      update public.airbnb_stays set booking_id = b where id = s.id;
    end if;
  end loop;
end;
$$;
create or replace function public.airbnb_match_after()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.airbnb_stays) then perform public.airbnb_match(); end if;
  return null;
end;
$$;
create trigger bookings_airbnb after insert or update or delete on public.bookings for each statement execute function public.airbnb_match_after();

-- ---------- called only by the server function ----------

-- The links that are due. Marks them as asked, so calls close together do nothing.
create or replace function public.airbnb_to_check(p_unit text, p_gap interval)
returns table (unit text, url text) language sql security definer set search_path = public as $$
  update public.airbnb_links l set checked_at = now()
  where l.url is not null and (p_unit is null or l.unit = p_unit) and (l.checked_at is null or l.checked_at < now() - p_gap)
  returning l.unit, l.url;
$$;

-- Stores what one link gave. After an error, or when the link was changed meanwhile, the known dates stay as they are.
create or replace function public.airbnb_store(p_unit text, p_url text, p_events jsonb, p_error text)
returns void language plpgsql security definer set search_path = public as $$
declare today date := (now() at time zone 'Africa/Dar_es_Salaam')::date;
begin
  perform pg_advisory_xact_lock(hashtext('airbnb'));
  perform 1 from public.airbnb_links where unit = p_unit and url = p_url for update;
  if not found then return; end if;
  if p_error is not null or jsonb_typeof(p_events) is distinct from 'array' then
    update public.airbnb_links set error = coalesce(left(p_error, 60), 'format') where unit = p_unit;
    return;
  end if;
  update public.airbnb_links set error = null, ok_at = now() where unit = p_unit;

  insert into public.airbnb_stays as a (unit, uid, kind, check_in, check_out, code)
    select distinct on (e.uid) p_unit, e.uid, e.kind, e.check_in, e.check_out, e.code
    from jsonb_to_recordset(p_events) as e(uid text, kind text, check_in date, check_out date, code text)
    where e.check_out > today
    on conflict (unit, uid) do update set kind = excluded.kind, check_in = excluded.check_in, check_out = excluded.check_out,
      code = coalesce(excluded.code, a.code), missing_since = null, gone_at = null
      where (a.kind, a.check_in, a.check_out, a.code) is distinct from (excluded.kind, excluded.check_in, excluded.check_out, coalesce(excluded.code, a.code))
        or a.missing_since is not null or a.gone_at is not null; -- an unchanged stay is not written again

  -- What Airbnb no longer shows must be missing in two checks before its dates are free. A stay that has begun runs to its
  -- end: calendars drop those by themselves.
  update public.airbnb_stays a set gone_at = case when a.missing_since < now() - interval '10 minutes' and (a.kind = 'block' or a.check_in > today) then now() end, missing_since = coalesce(a.missing_since, now())
    where a.unit = p_unit and a.gone_at is null
      and not exists (select 1 from jsonb_to_recordset(p_events) as e(uid text) where e.uid = a.uid);
  delete from public.airbnb_stays a where a.unit = p_unit and a.kind = 'block' and (a.gone_at is not null or a.check_out <= today);
  perform public.airbnb_match();
end;
$$;

-- Our calendar for Airbnb: dates only, and never the stays that came from Airbnb itself.
create or replace function public.airbnb_feed(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare u text;
begin
  update public.airbnb_links set read_at = now() where token = p_token returning unit into u;
  if u is null then return null; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('uid', md5(k.id), 'from', lower(d.r), 'to', upper(d.r)) order by lower(d.r)), '[]'::jsonb)
    from public.bookings k, lateral (select public.booking_dates(k.data) r) d
    where k.deleted_at is null and k.data->>'unit' = u and coalesce(k.data->>'source', '') <> 'airbnb'
      and d.r is not null and upper(d.r) > (now() at time zone 'Africa/Dar_es_Salaam')::date - 90);
end;
$$;

-- ---------- called by the app ----------

-- the state of both links, for owner and managers. Airbnb's link itself is never given back.
create or replace function public.airbnb_settings()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.sees_money() then raise exception 'not allowed' using errcode = '42501'; end if;
  return (select jsonb_agg(jsonb_build_object('unit', unit, 'linked', url is not null, 'token', token, 'okAt', ok_at, 'checkedAt', checked_at, 'error', error, 'readAt', read_at) order by unit) from public.airbnb_links);
end;
$$;

-- sets, changes or (with an empty address) removes Airbnb's link. The dates that came from the old link go with it; bookings stay.
create or replace function public.set_airbnb_link(p_unit text, p_url text)
returns text language plpgsql security definer set search_path = public as $$
declare
  u text := nullif(btrim(coalesce(p_url, '')), '');
  old public.airbnb_links;
begin
  if not public.sees_money() then raise exception 'not allowed' using errcode = '42501'; end if;
  if u is not null and (char_length(u) > 500 or u !~ '^https://([a-z]+\.)?airbnb\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})/calendar/ical/[A-Za-z0-9_-]+\.ics\?[^\s#@]+$') then return 'address'; end if;
  perform pg_advisory_xact_lock(hashtext('airbnb'));
  select * into old from public.airbnb_links where unit = p_unit for update;
  if not found then return 'unit'; end if;
  if exists (select 1 from public.airbnb_links l where l.unit <> p_unit and split_part(l.url, '?', 1) = split_part(u, '?', 1)) then return 'same'; end if;
  if old.url is not distinct from u then return 'ok'; end if;
  update public.airbnb_links set url = u, checked_at = null, ok_at = null, error = null where unit = p_unit;
  if split_part(old.url, '?', 1) is distinct from split_part(u, '?', 1) then delete from public.airbnb_stays where unit = p_unit; end if;
  -- who did it, without the link
  insert into public.audit_log (actor, actor_email, table_name, row_id, action, old_data, new_data)
    values (auth.uid(), (select email from auth.users where id = auth.uid()), 'airbnb_links', p_unit, 'edit',
      jsonb_build_object('unit', p_unit, 'linked', old.url is not null), jsonb_build_object('unit', p_unit, 'linked', u is not null));
  return 'ok';
end;
$$;

-- "Keep ours": the team has seen that Airbnb differs from the booking
create or replace function public.airbnb_keep(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member() then raise exception 'not allowed' using errcode = '42501'; end if;
  update public.airbnb_stays set kept = case when gone_at is not null then 'gone' else check_in || '/' || check_out end where id = p_id and booking_id is not null;
end;
$$;

do $$ declare f text; begin
  foreach f in array array['booking_dates(jsonb)', 'airbnb_match()', 'airbnb_match_after()', 'airbnb_to_check(text,interval)', 'airbnb_store(text,text,jsonb,text)', 'airbnb_feed(text)',
    'airbnb_settings()', 'set_airbnb_link(text,text)', 'airbnb_keep(uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
  foreach f in array array['airbnb_to_check(text,interval)', 'airbnb_store(text,text,jsonb,text)', 'airbnb_feed(text)'] loop
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
  foreach f in array array['airbnb_settings()', 'set_airbnb_link(text,text)', 'airbnb_keep(uuid)'] loop
    execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;

alter publication supabase_realtime add table public.airbnb_stays;

-- Asks our server function to read Airbnb's calendars every 15 minutes. (A practice database has no such clock, and skips this.)
do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net with schema extensions;
    perform cron.schedule('airbnb-calendar', '*/15 * * * *', $job$ select net.http_post(url := 'https://ajanwxumictvchwrarhh.supabase.co/functions/v1/stay-pay', body := '{"action":"airbnb"}'::jsonb, timeout_milliseconds := 30000) $job$);
    perform cron.schedule('airbnb-calendar-log', '20 2 * * *', $job$ delete from cron.job_run_details where end_time < now() - interval '7 days' $job$);
  end if;
end $$;

commit;
