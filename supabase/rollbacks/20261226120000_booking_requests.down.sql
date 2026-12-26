-- Undo 20261226120000_booking_requests.sql. Existing bookings are not affected.
-- The requests guests have sent are kept in safety.booking_requests_rollback before the table goes.

begin;

create schema if not exists safety;
create table safety.booking_requests_rollback as select * from public.booking_requests;
create table safety.booking_site_rollback as select * from public.booking_site;

drop function if exists public.request_booking(text, date, date, int, text, text, text, text);
drop function if exists public.public_booking_info();
drop function if exists public.taken_ranges();
alter publication supabase_realtime drop table public.booking_requests;
drop table public.booking_requests;
drop table public.booking_site;
drop function if exists public.stamp_request();

commit;
