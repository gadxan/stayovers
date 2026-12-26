-- Stayover Mikocheni — requests from the public booking site (/book).
-- Reverse with: supabase/rollbacks/20261226120000_booking_requests.down.sql
--
-- What changes (nothing existing is altered; no records are touched):
--  * booking_requests  stay requests sent by guests. Signed-in team members read and answer them.
--  * booking_site      one row of settings: nightly prices, minimum nights, WhatsApp number, on/off.
--  * Two functions are open to signed-out visitors, and nothing else is:
--      public_booking_info()  prices + the date ranges that are taken. No names, amounts or phone numbers.
--      request_booking(...)   checks and stores one request. It never creates a booking or blocks dates.

begin;

create table public.booking_site (
  id int primary key default 1 check (id = 1),
  is_open boolean not null default true,
  price_bottom numeric check (price_bottom > 0),
  price_top numeric check (price_top > 0),
  min_nights int not null default 1 check (min_nights between 1 and 30),
  whatsapp text check (whatsapp ~ '^[0-9]{9,15}$'),
  updated_at timestamptz not null default now()
);
insert into public.booking_site (id) values (1);

create table public.booking_requests (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  unit text not null check (unit in ('bottom', 'top')),
  check_in date not null,
  check_out date not null,
  guests int not null check (guests between 1 and 4),
  name text not null check (char_length(name) between 2 and 80),
  phone text not null check (char_length(phone) between 7 and 24),
  email text check (char_length(email) <= 120),
  note text check (char_length(note) <= 600),
  quoted numeric,
  status text not null default 'new' check (status in ('new', 'accepted', 'declined')),
  booking_id text,
  handled_by uuid,
  handled_at timestamptz,
  created_at timestamptz not null default now(),
  check (check_out > check_in)
);
create index booking_requests_status on public.booking_requests (status, created_at desc);
create index booking_requests_created on public.booking_requests (created_at);

alter table public.booking_site enable row level security;
alter table public.booking_requests enable row level security;
revoke all on public.booking_site, public.booking_requests from anon, authenticated;
grant select on public.booking_site, public.booking_requests to authenticated;
grant update (is_open, price_bottom, price_top, min_nights, whatsapp) on public.booking_site to authenticated;
grant update (status, booking_id) on public.booking_requests to authenticated;

create policy "booking_site: members read" on public.booking_site
  for select to authenticated using (public.is_member());
create policy "booking_site: money roles edit" on public.booking_site
  for update to authenticated using (public.sees_money()) with check (public.sees_money());
create policy "booking_requests: members read" on public.booking_requests
  for select to authenticated using (public.is_member());
create policy "booking_requests: members answer" on public.booking_requests
  for update to authenticated using (public.is_member()) with check (public.is_member());

-- who answered, and when
create or replace function public.stamp_request()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    new.handled_by := case when new.status = 'new' then null else auth.uid() end;
    new.handled_at := case when new.status = 'new' then null else now() end;
  end if;
  return new;
end;
$$;
revoke all on function public.stamp_request() from public, anon, authenticated;
create trigger booking_requests_stamp before update on public.booking_requests for each row execute function public.stamp_request();
create trigger booking_requests_audit after insert or update or delete on public.booking_requests for each row execute function public.audit_row();
create trigger booking_site_audit after insert or update or delete on public.booking_site for each row execute function public.audit_row();

-- the live bookings that have two valid dates (dates are kept as text inside data)
create or replace function public.taken_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select s.u, s.i::date, s.o::date
  from (select data->>'unit' u, data->>'checkIn' i, data->>'checkOut' o
        from public.bookings where deleted_at is null offset 0) s
  where s.u in ('bottom', 'top')
    and case when s.i ~ '^\d{4}-\d{2}-\d{2}$' and s.o ~ '^\d{4}-\d{2}-\d{2}$' then s.i < s.o else false end;
$$;
revoke all on function public.taken_ranges() from public, anon, authenticated;

create or replace function public.public_booking_info()
returns jsonb language sql stable security definer set search_path = public as $$
  with t as (select (now() at time zone 'Africa/Dar_es_Salaam')::date as today)
  select jsonb_build_object(
    'today', t.today,
    'open', s.is_open,
    'minNights', s.min_nights,
    'whatsapp', s.whatsapp,
    'prices', jsonb_build_object('bottom', s.price_bottom, 'top', s.price_top),
    'taken', coalesce((select jsonb_agg(jsonb_build_object('unit', r.unit, 'from', greatest(r.start_date, t.today), 'to', r.end_date) order by r.start_date)
                       from public.taken_ranges() r where r.end_date > t.today and r.start_date < t.today + 400), '[]'::jsonb))
  from t, public.booking_site s where s.id = 1;
$$;

create or replace function public.request_booking(
  p_unit text, p_check_in date, p_check_out date, p_guests int,
  p_name text, p_phone text, p_email text default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  today date := (now() at time zone 'Africa/Dar_es_Salaam')::date;
  site public.booking_site;
  nm text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  ph text := regexp_replace(coalesce(p_phone, ''), '[^0-9+]', '', 'g');
  em text := nullif(btrim(coalesce(p_email, '')), '');
  nt text := nullif(btrim(coalesce(p_note, '')), '');
  nights int := p_check_out - p_check_in;
  rate numeric;
  r public.booking_requests;
begin
  select * into site from public.booking_site where id = 1;
  if not site.is_open then return jsonb_build_object('ok', false, 'error', 'closed'); end if;
  if p_unit is null or p_unit not in ('bottom', 'top') then return jsonb_build_object('ok', false, 'error', 'unit'); end if;
  if nights is null or nights < 1 or nights > 60 or p_check_in < today or p_check_in > today + 365 then
    return jsonb_build_object('ok', false, 'error', 'dates'); end if;
  if nights < site.min_nights then return jsonb_build_object('ok', false, 'error', 'min_nights'); end if;
  if p_guests is null or p_guests not between 1 and 4 then return jsonb_build_object('ok', false, 'error', 'guests'); end if;
  if char_length(nm) not between 2 and 80 then return jsonb_build_object('ok', false, 'error', 'name'); end if;
  if ph !~ '^\+?[0-9]{9,15}$' then return jsonb_build_object('ok', false, 'error', 'phone'); end if;
  if em is not null and (char_length(em) > 120 or em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then
    return jsonb_build_object('ok', false, 'error', 'email'); end if;
  if char_length(nt) > 600 then return jsonb_build_object('ok', false, 'error', 'note'); end if;

  perform pg_advisory_xact_lock(hashtext('request_booking'));

  -- pressing Send twice returns the same request instead of making a second one
  select * into r from public.booking_requests
    where phone = ph and unit = p_unit and check_in = p_check_in and check_out = p_check_out
      and status = 'new' and created_at > now() - interval '1 day' limit 1;
  if found then return jsonb_build_object('ok', true, 'ref', r.ref, 'quoted', r.quoted); end if;

  if exists (select 1 from public.taken_ranges() t where t.unit = p_unit and t.start_date < p_check_out and p_check_in < t.end_date) then
    return jsonb_build_object('ok', false, 'error', 'taken'); end if;
  -- spam limits: 4 a day per phone number, 60 a day in total
  if (select count(*) from public.booking_requests where phone = ph and created_at > now() - interval '1 day') >= 4
     or (select count(*) from public.booking_requests where created_at > now() - interval '1 day') >= 60 then
    return jsonb_build_object('ok', false, 'error', 'busy'); end if;

  rate := case p_unit when 'bottom' then site.price_bottom else site.price_top end;
  insert into public.booking_requests (ref, unit, check_in, check_out, guests, name, phone, email, note, quoted)
  values ('SO' || upper(substr(md5(gen_random_uuid()::text), 1, 6)), p_unit, p_check_in, p_check_out, p_guests, nm, ph, em, nt, rate * nights)
  returning * into r;
  return jsonb_build_object('ok', true, 'ref', r.ref, 'quoted', r.quoted);
end;
$$;

revoke all on function public.public_booking_info() from public;
revoke all on function public.request_booking(text, date, date, int, text, text, text, text) from public;
grant execute on function public.public_booking_info() to anon, authenticated;
grant execute on function public.request_booking(text, date, date, int, text, text, text, text) to anon, authenticated;

alter publication supabase_realtime add table public.booking_requests;

commit;
