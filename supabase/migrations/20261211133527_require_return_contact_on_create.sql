-- New rows in the two return sheets need the person who spoke to the customer.
-- Existing rows are untouched; older clients and spreadsheet imports use this guard too.
create function public.require_return_contact_on_create()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if exists (
    select 1 from public.lists l
    where l.id = new.list_id and l.sheet_role in ('returns', 'service')
  ) and length(btrim(coalesce(new.sheet_contact, ''))) = 0 then
    raise exception 'Who spoke is required for a new return row' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function public.require_return_contact_on_create() from public, anon, authenticated;

create trigger require_return_contact_on_create_before_insert
  before insert on public.tasks
  for each row execute function public.require_return_contact_on_create();
