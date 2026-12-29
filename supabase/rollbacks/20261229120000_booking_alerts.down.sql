-- Undo 20261229120000_booking_alerts.sql. Deploy the older stay-pay function first (it does not use these).
-- Only the record of which WhatsApp messages were sent is lost; bookings, requests and payments are not touched.
begin;
drop function public.alert_sent(uuid, text);
drop function public.alerts_to_send();
drop function public.booking_events();
drop table public.booking_alerts;
delete from public.server_keys where name in ('alert_url', 'alert');
commit;
