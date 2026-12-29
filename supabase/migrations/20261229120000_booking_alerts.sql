-- WhatsApp messages to the owner about the guest site: a booking request, a paid booking, a payment for dates already taken.
--  * booking_alerts      which events were handed over, so each is told once and a failed one is tried again
--  * alerts_to_send()    the events not told yet (unit, dates and amount only: no guest names or phones)
--  * alert_sent()        marks one as told
-- Where they go is the address kept in server_keys under "alert_url"; without it nothing is sent.
-- Only adds things: no existing table or row changes. Undo: supabase/rollbacks/20261229120000_booking_alerts.down.sql
begin;

create table public.booking_alerts (
  id uuid not null references public.booking_requests(id),
  kind text not null check (kind in ('request', 'booked', 'clash')),
  tried_at timestamptz not null default now(),
  sent_at timestamptz,
  primary key (id, kind)
);
alter table public.booking_alerts enable row level security;
revoke all on public.booking_alerts from public, anon, authenticated;

-- What there is to tell, from the last 3 days. A test payment is not told.
create or replace function public.booking_events()
returns table (id uuid, kind text, unit text, check_in date, check_out date, amount numeric, at timestamptz)
language sql stable security definer set search_path = public as $$
  select q.id, 'request', q.unit, q.check_in, q.check_out, q.quoted, q.created_at
    from public.booking_requests q where q.status = 'new' and q.created_at > now() - interval '3 days'
  union all
  select q.id, case q.status when 'accepted' then 'booked' else 'clash' end, q.unit, q.check_in, q.check_out, b.amount, b.paid_at
    from public.booking_payments b join public.booking_requests q on q.id = b.id
    where b.live and b.status = 'paid' and q.status in ('accepted', 'clash') and b.paid_at > now() - interval '3 days';
$$;

-- Takes up to 10 events and marks them as tried, so calls close together do not send one twice. One that failed comes again after 2 minutes.
create or replace function public.alerts_to_send()
returns jsonb language sql security definer set search_path = public as $$
  with due as (
    select e.* from public.booking_events() e left join public.booking_alerts a on a.id = e.id and a.kind = e.kind
    where a.id is null or (a.sent_at is null and a.tried_at < now() - interval '2 minutes')
    order by e.at limit 10
  ), mine as (
    insert into public.booking_alerts as a (id, kind) select d.id, d.kind from due d
    on conflict (id, kind) do update set tried_at = now() where a.sent_at is null and a.tried_at < now() - interval '2 minutes'
    returning a.id, a.kind
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'unit', d.unit, 'checkIn', d.check_in, 'checkOut', d.check_out, 'amount', d.amount) order by d.at), '[]'::jsonb)
  from due d join mine m on m.id = d.id and m.kind = d.kind;
$$;

create or replace function public.alert_sent(p_id uuid, p_kind text)
returns void language sql security definer set search_path = public as $$
  update public.booking_alerts set sent_at = now() where id = p_id and kind = p_kind and sent_at is null;
$$;

do $$ declare f text; begin
  foreach f in array array['booking_events()', 'alerts_to_send()', 'alert_sent(uuid,text)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;

-- what is already there was seen before this existed
insert into public.booking_alerts (id, kind, sent_at) select e.id, e.kind, now() from public.booking_events() e;

commit;
