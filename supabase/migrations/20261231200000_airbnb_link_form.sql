-- Airbnb also gives links of a newer form: /calendar/ical/t/<secret>.ics, with nothing after it. Accept both forms.
-- Changes one function only, no data.
begin;
create or replace function public.set_airbnb_link(p_unit text, p_url text)
returns text language plpgsql security definer set search_path = public as $$
declare
  u text := nullif(btrim(coalesce(p_url, '')), '');
  old public.airbnb_links;
begin
  if not public.sees_money() then raise exception 'not allowed' using errcode = '42501'; end if;
  if u is not null and (char_length(u) > 500 or u !~ '^https://([a-z]+\.)?airbnb\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})/calendar/ical/([A-Za-z0-9_-]+\.ics\?[^\s#@]+|t/[A-Za-z0-9_-]{16,}\.ics(\?[^\s#@]+)?)$') then return 'address'; end if;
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
revoke all on function public.set_airbnb_link(text,text) from public, anon;
grant execute on function public.set_airbnb_link(text,text) to authenticated;
commit;
