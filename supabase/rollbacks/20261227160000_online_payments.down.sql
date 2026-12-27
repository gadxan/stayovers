-- Undo 20261227160000_online_payments.sql. Bookings that guests paid for stay in the calendar.
-- Payments and requests are copied to the safety schema first.
-- Deploy the older app and remove the server function "stay-pay" as well.

begin;

create schema if not exists safety;
create table safety.booking_payments_rollback as select * from public.booking_payments;
create table safety.booking_requests_before_pay_rollback as select * from public.booking_requests;
create table safety.push_subscriptions_rollback as select * from public.push_subscriptions;

drop function public.start_online_booking(text, date, date, int, text, text, text, text, boolean);
drop function public.attach_payment(uuid, text, text, timestamptz);
drop function public.close_payment(uuid);
drop function public.payments_to_check(uuid, interval);
drop function public.confirm_payment(uuid, numeric, numeric, text);
drop function public.payment_id(text);
drop function public.record_fee(uuid, numeric, text);
drop function public.payment_state(uuid);
drop function public.new_online_stays();
drop function public.push_targets();
drop function public.push_forget(text);
drop function public.server_key(text, jsonb);
drop table public.booking_payments;
drop table public.push_subscriptions;
drop table public.server_keys;

create or replace function public.taken_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select s.u, s.i::date, s.o::date
  from (select data->>'unit' u, data->>'checkIn' i, data->>'checkOut' o
        from public.bookings where deleted_at is null offset 0) s
  where s.u in ('bottom', 'top')
    and case when s.i ~ '^\d{4}-\d{2}-\d{2}$' and s.o ~ '^\d{4}-\d{2}-\d{2}$' then s.i < s.o else false end;
$$;
drop function public.booked_ranges();
create or replace function public.public_booking_info()
returns jsonb language sql stable security definer set search_path = public as $$
  with t as (select (now() at time zone 'Africa/Dar_es_Salaam')::date as today)
  select jsonb_build_object(
    'today', t.today, 'open', s.is_open, 'minNights', s.min_nights, 'whatsapp', s.whatsapp,
    'prices', jsonb_build_object('bottom', s.price_bottom, 'top', s.price_top),
    'taken', coalesce((select jsonb_agg(jsonb_build_object('unit', r.unit, 'from', greatest(r.start_date, t.today), 'to', r.end_date) order by r.start_date)
                       from public.taken_ranges() r where r.end_date > t.today and r.start_date < t.today + 400), '[]'::jsonb))
  from t, public.booking_site s where s.id = 1;
$$;

-- a paid clash goes back to the team as an open request; unpaid and test ones are closed
update public.booking_requests set status = case status when 'clash' then 'new' else 'declined' end where status in ('unpaid', 'clash', 'test');
alter table public.booking_requests drop constraint booking_requests_status_check;
alter table public.booking_requests add constraint booking_requests_status_check check (status in ('new', 'accepted', 'declined'));
alter table public.booking_requests drop column hold_until;
alter table public.booking_site drop column pay_online;

commit;
