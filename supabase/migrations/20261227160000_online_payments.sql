-- Stayover Mikocheni — guests pay online (Snippe) and the stay is booked at once.
-- Reverse with: supabase/rollbacks/20261227160000_online_payments.down.sql
--
-- What changes (no existing record is altered):
--  * booking_site.pay_online   the switch. Off until the owner turns it on.
--  * booking_requests.status   gets 'unpaid' (dates held while the guest pays), 'clash' (paid, but the dates
--                              were taken meanwhile) and 'test' (paid with Snippe's test mode: no booking is made).
--  * booking_payments          one row per online payment. Owner and managers read it; only the server writes it.
--  * push_subscriptions        phones that asked for alerts. Each person sees only their own.
--  * server_keys               keys that the server function makes for itself. Nobody can read it through the app.
--  * taken_ranges() also counts dates that are on hold.
-- The functions at the end can be called only by the server function "stay-pay".

begin;

alter table public.booking_site add column pay_online boolean not null default false;
grant update (pay_online) on public.booking_site to authenticated;

alter table public.booking_requests drop constraint booking_requests_status_check;
alter table public.booking_requests add constraint booking_requests_status_check
  check (status in ('new', 'accepted', 'declined', 'unpaid', 'clash', 'test'));
alter table public.booking_requests add column hold_until timestamptz;

create table public.booking_payments (
  id uuid primary key references public.booking_requests(id),
  reference text unique,
  checkout_url text,
  amount numeric not null check (amount > 0),
  fees numeric not null default 0,
  channel text,
  live boolean not null,
  status text not null default 'open' check (status in ('open', 'paid', 'closed')),
  expires_at timestamptz,
  checked_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create index booking_payments_open on public.booking_payments (created_at) where status = 'open';
create index booking_payments_paid on public.booking_payments (paid_at desc) where status = 'paid';

create table public.push_subscriptions (
  endpoint text primary key check (char_length(endpoint) <= 1000 and
    endpoint ~ '^https://([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)/'),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{16,40}$'),
  created_at timestamptz not null default now()
);

create table public.server_keys (name text primary key, value jsonb not null);

alter table public.booking_payments enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.server_keys enable row level security;
revoke all on public.booking_payments, public.push_subscriptions, public.server_keys from public, anon, authenticated;
grant select on public.booking_payments to authenticated;
grant select, insert, delete on public.push_subscriptions to authenticated;
create policy "booking_payments: money roles read" on public.booking_payments for select to authenticated using (public.sees_money());
create policy "push: own read" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
create policy "push: own add" on public.push_subscriptions for insert to authenticated with check (user_id = auth.uid() and public.is_member());
create policy "push: own remove" on public.push_subscriptions for delete to authenticated using (user_id = auth.uid());

create trigger booking_payments_audit after insert or delete on public.booking_payments for each row execute function public.audit_row();
create trigger booking_payments_audit_paid after update on public.booking_payments for each row
  when (old.status is distinct from new.status) execute function public.audit_row();

-- dates that nobody else can book: real bookings, and stays being paid for right now
create or replace function public.booked_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select s.u, s.i::date, s.o::date
  from (select data->>'unit' u, data->>'checkIn' i, data->>'checkOut' o
        from public.bookings where deleted_at is null offset 0) s
  where s.u in ('bottom', 'top')
    and case when s.i ~ '^\d{4}-\d{2}-\d{2}$' and s.o ~ '^\d{4}-\d{2}-\d{2}$' then s.i < s.o else false end;
$$;
create or replace function public.taken_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select * from public.booked_ranges()
  union all
  select q.unit, q.check_in, q.check_out from public.booking_requests q where q.status = 'unpaid' and q.hold_until > now();
$$;

create or replace function public.public_booking_info()
returns jsonb language sql stable security definer set search_path = public as $$
  with t as (select (now() at time zone 'Africa/Dar_es_Salaam')::date as today)
  select jsonb_build_object(
    'today', t.today,
    'open', s.is_open,
    'payOnline', s.pay_online,
    'minNights', s.min_nights,
    'whatsapp', s.whatsapp,
    'prices', jsonb_build_object('bottom', s.price_bottom, 'top', s.price_top),
    'taken', coalesce((select jsonb_agg(jsonb_build_object('unit', r.unit, 'from', greatest(r.start_date, t.today), 'to', r.end_date) order by r.start_date)
                       from public.taken_ranges() r where r.end_date > t.today and r.start_date < t.today + 400), '[]'::jsonb))
  from t, public.booking_site s where s.id = 1;
$$;

-- ---------- called only by the server function ----------

-- Checks the stay, works out the price here (never from the browser) and holds the dates for 30 minutes.
create or replace function public.start_online_booking(
  p_unit text, p_check_in date, p_check_out date, p_guests int,
  p_name text, p_phone text, p_email text, p_note text, p_live boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  site public.booking_site;
  rate numeric;
  ph text := regexp_replace(coalesce(p_phone, ''), '[^0-9+]', '', 'g');
  r public.booking_requests;
  pay public.booking_payments;
  res jsonb;
begin
  select * into site from public.booking_site where id = 1;
  if p_live and not site.pay_online then return jsonb_build_object('ok', false, 'error', 'closed'); end if;
  if p_unit is null or p_unit not in ('bottom', 'top') then return jsonb_build_object('ok', false, 'error', 'unit'); end if;
  rate := case p_unit when 'bottom' then site.price_bottom else site.price_top end;
  if rate is null then return jsonb_build_object('ok', false, 'error', 'price'); end if;

  perform pg_advisory_xact_lock(hashtext('request_booking'));

  -- the same guest coming back to pay for the same stay gets the same payment page
  select q.* into r from public.booking_requests q join public.booking_payments b on b.id = q.id
    where q.phone = ph and q.unit = p_unit and q.check_in = p_check_in and q.check_out = p_check_out and q.guests = p_guests
      and q.status = 'unpaid' and b.live = p_live and b.status = 'open' and b.checkout_url is not null and b.expires_at > now() + interval '3 minutes'
    limit 1;
  if found then
    select * into pay from public.booking_payments where id = r.id;
    return jsonb_build_object('ok', true, 'id', r.id, 'ref', r.ref, 'amount', pay.amount, 'url', pay.checkout_url);
  end if;

  if (select count(*) from public.booking_requests where status = 'unpaid' and hold_until > now() and phone = ph) >= 2 then
    return jsonb_build_object('ok', false, 'error', 'busy'); end if;

  -- all other checks and limits are the ones for an ordinary request
  res := public.request_booking(p_unit, p_check_in, p_check_out, p_guests, p_name, p_phone, p_email, p_note);
  if not (res->>'ok')::boolean then return res; end if;
  update public.booking_requests set status = 'unpaid', hold_until = now() + interval '30 minutes', quoted = rate * (check_out - check_in)
    where ref = res->>'ref' and status = 'new' returning * into r;
  if r.id is null then raise exception 'could not hold the stay'; end if;
  insert into public.booking_payments (id, amount, live) values (r.id, r.quoted, p_live)
    on conflict (id) do nothing;
  return jsonb_build_object('ok', true, 'id', r.id, 'ref', r.ref, 'amount', r.quoted);
end;
$$;

create or replace function public.attach_payment(p_id uuid, p_reference text, p_url text, p_expires timestamptz)
returns void language sql security definer set search_path = public as $$
  update public.booking_payments set reference = p_reference, checkout_url = p_url, expires_at = p_expires where id = p_id and status = 'open';
$$;

-- the payment page could not be opened, or it ended unpaid: the dates are free again
create or replace function public.close_payment(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.booking_payments set status = 'closed' where id = p_id and status = 'open';
  if found then update public.booking_requests set hold_until = now() where id = p_id and status = 'unpaid'; end if;
end;
$$;

-- Payments that may have been paid since we last asked Snippe (one that ended is asked again only by name: mobile money can arrive late). Marks them as asked, so calls close together do nothing.
create or replace function public.payments_to_check(p_id uuid, p_gap interval)
returns table (id uuid, reference text, live boolean, amount numeric)
language sql security definer set search_path = public as $$
  update public.booking_payments b set checked_at = now()
  where b.id in (select x.id from public.booking_payments x
                 where (x.status = 'open' or x.status = 'closed' and p_id is not null) and x.reference is not null and x.created_at > now() - interval '3 days'
                   and (p_id is null or x.id = p_id) and (x.checked_at is null or x.checked_at < now() - p_gap)
                 order by x.checked_at nulls first limit 10 for update skip locked)
  returning b.id, b.reference, b.live, b.amount;
$$;

-- Snippe says it is paid: make the booking. Safe to call twice; only the first call does anything.
create or replace function public.confirm_payment(p_id uuid, p_amount numeric, p_fees numeric, p_channel text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  pay public.booking_payments;
  r public.booking_requests;
  outcome text;
  bid text;
begin
  perform pg_advisory_xact_lock(hashtext('request_booking'));
  select * into pay from public.booking_payments where id = p_id for update;
  if not found then return jsonb_build_object('first', false, 'state', 'unknown'); end if;
  select * into r from public.booking_requests where id = p_id for update;
  if pay.status = 'paid' then return jsonb_build_object('first', false, 'state', r.status); end if;
  if p_amount is null or p_amount < pay.amount then return jsonb_build_object('first', false, 'state', 'short'); end if;

  if not pay.live then outcome := 'test';
  elsif r.status <> 'unpaid' or exists (select 1 from public.booked_ranges() t where t.unit = r.unit and t.start_date < r.check_out and r.check_in < t.end_date) then outcome := 'clash';
  else
    outcome := 'accepted';
    bid := 'web-' || r.ref;
    insert into public.bookings (id, data) values (bid, jsonb_strip_nulls(jsonb_build_object(
      'unit', r.unit, 'source', 'website', 'guest', r.name, 'phone', r.phone, 'origin', '', 'agent', '',
      'checkIn', r.check_in, 'checkOut', r.check_out, 'amount', p_amount, 'fees', greatest(coalesce(p_fees, 0), 0), 'guests', r.guests,
      'idType', 'passport', 'idNumber', '', 'idDocs', '[]'::jsonb,
      'notes', concat_ws(' ', 'Paid online, reference ' || r.ref || '.', 'Email: ' || r.email || '.', r.note),
      'createdAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'updatedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
  end if;
  update public.booking_payments set status = 'paid', paid_at = now(), amount = p_amount, fees = greatest(coalesce(p_fees, 0), 0), channel = p_channel where id = p_id;
  update public.booking_requests set status = outcome, booking_id = bid, hold_until = null where id = p_id;
  return jsonb_build_object('first', true, 'state', outcome, 'ref', r.ref, 'unit', r.unit, 'checkIn', r.check_in, 'checkOut', r.check_out, 'amount', p_amount);
end;
$$;

create or replace function public.payment_id(p_reference text)
returns uuid language sql stable security definer set search_path = public as $$ select id from public.booking_payments where reference = p_reference; $$;

-- Snippe's fee is only in its message, which can come after the guest's return has already booked the stay.
create or replace function public.record_fee(p_id uuid, p_fees numeric, p_channel text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.booking_payments set fees = p_fees, channel = coalesce(channel, p_channel) where id = p_id and status = 'paid' and fees = 0 and p_fees > 0 and p_fees < amount;
  if found then
    update public.bookings set data = jsonb_set(data, '{fees}', to_jsonb(p_fees))
      where id = (select booking_id from public.booking_requests where id = p_id) and data->'fees' = '0'::jsonb;
  end if;
end;
$$;

-- what the guest sees on coming back from the payment page
create or replace function public.payment_state(p_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('state', case when b.status = 'paid' then q.status when b.status = 'closed' or b.expires_at < now() then 'ended' else 'unpaid' end,
    'ref', q.ref, 'unit', q.unit, 'checkIn', q.check_in, 'checkOut', q.check_out, 'guests', q.guests, 'amount', b.amount,
    'url', case when b.status = 'open' and b.expires_at > now() then b.checkout_url end)
  from public.booking_payments b join public.booking_requests q on q.id = b.id where b.id = p_id;
$$;

-- For the phone widget: the latest paid stays. Dates and unit only (the public calendar shows those too): no names, phones or amounts.
create or replace function public.new_online_stays()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('unit', x.unit, 'from', x.check_in, 'to', x.check_out, 'at', x.paid_at) order by x.paid_at desc), '[]'::jsonb)
  from (select q.unit, q.check_in, q.check_out, b.paid_at from public.booking_payments b
        join public.booking_requests q on q.id = b.id join public.bookings k on k.id = q.booking_id and k.deleted_at is null
        where b.status = 'paid' and b.live and q.status = 'accepted' and b.paid_at > now() - interval '7 days'
        order by b.paid_at desc limit 5) x;
$$;

create or replace function public.push_targets()
returns table (endpoint text, p256dh text, auth text)
language sql stable security definer set search_path = public as $$
  select s.endpoint, s.p256dh, s.auth from public.push_subscriptions s join public.profiles p on p.id = s.user_id where p.removed_at is null;
$$;
create or replace function public.push_forget(p_endpoint text)
returns void language sql security definer set search_path = public as $$ delete from public.push_subscriptions where endpoint = p_endpoint; $$;
-- the first value offered under a name is kept for good
create or replace function public.server_key(p_name text, p_value jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if p_value is not null then insert into public.server_keys (name, value) values (p_name, p_value) on conflict (name) do nothing; end if;
  return (select value from public.server_keys where name = p_name);
end;
$$;

do $$ declare f text; begin
  foreach f in array array['booked_ranges()', 'taken_ranges()', 'start_online_booking(text,date,date,int,text,text,text,text,boolean)', 'attach_payment(uuid,text,text,timestamptz)',
    'close_payment(uuid)', 'payments_to_check(uuid,interval)', 'confirm_payment(uuid,numeric,numeric,text)', 'payment_id(text)', 'record_fee(uuid,numeric,text)', 'payment_state(uuid)', 'new_online_stays()',
    'push_targets()', 'push_forget(text)', 'server_key(text,jsonb)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;

commit;
