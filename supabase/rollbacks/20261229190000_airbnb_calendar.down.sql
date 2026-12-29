-- Undo 20261229190000_airbnb_calendar.sql. Deploy the older stay-pay function and app first (they do not use these).
-- Lost: the two Airbnb links and the dates read from them (Airbnb still has both). Bookings are not touched.
-- The extensions pg_cron and pg_net stay installed; without the two jobs they do nothing.
begin;
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobname) from cron.job where jobname in ('airbnb-calendar', 'airbnb-calendar-log');
  end if;
end $$;
drop trigger bookings_airbnb on public.bookings;
create or replace function public.booked_ranges()
returns table (unit text, start_date date, end_date date)
language sql stable security definer set search_path = public as $$
  select s.u, s.i::date, s.o::date
  from (select data->>'unit' u, data->>'checkIn' i, data->>'checkOut' o
        from public.bookings where deleted_at is null offset 0) s
  where s.u in ('bottom', 'top')
    and case when s.i ~ '^\d{4}-\d{2}-\d{2}$' and s.o ~ '^\d{4}-\d{2}-\d{2}$' then s.i < s.o else false end;
$$;
drop function public.airbnb_keep(uuid);
drop function public.set_airbnb_link(text, text);
drop function public.airbnb_settings();
drop function public.airbnb_feed(text);
drop function public.airbnb_store(text, text, jsonb, text);
drop function public.airbnb_to_check(text, interval);
drop function public.airbnb_match_after();
drop function public.airbnb_match();
drop function public.booking_dates(jsonb);
drop table public.airbnb_stays;
drop table public.airbnb_links;
commit;
