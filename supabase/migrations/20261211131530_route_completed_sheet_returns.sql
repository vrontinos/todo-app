-- The two return sheets share one completed sheet while keeping each task's identity,
-- notes, and attachments. A role survives list renames and scopes routing by owner.
alter table public.lists
  add column sheet_role text
    constraint lists_sheet_role_check check (sheet_role in ('returns', 'service', 'completed'));

create unique index lists_owner_sheet_role_key
  on public.lists (owner_user_id, sheet_role) where sheet_role is not null;

alter table public.tasks
  add column sheet_origin_list_id bigint references public.lists(id) on delete set null;

create index tasks_sheet_origin_list_id_idx on public.tasks (sheet_origin_list_id)
  where sheet_origin_list_id is not null;

-- Route updates from every client, including older installed versions and bulk actions.
-- This is invoker security: the existing task RLS policies still check both lists.
create function public.route_completed_sheet_return()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  old_role text;
  old_owner uuid;
  new_role text;
  destination_id bigint;
  origin_role text;
begin
  select l.sheet_role, l.owner_user_id into old_role, old_owner
    from public.lists l where l.id = old.list_id;

  if new.list_id is distinct from old.list_id then
    select l.sheet_role into new_role from public.lists l
      where l.id = new.list_id and l.owner_user_id = old_owner;
  else
    new_role := old_role;
  end if;

  if old_role in ('returns', 'service')
     and ((not old.completed and new.completed) or new_role = 'completed') then
    select l.id into destination_id from public.lists l
      where l.owner_user_id = old_owner and l.sheet_role = 'completed'
        and l.view_mode = 'sheet';
    if destination_id is null then
      raise exception 'Completed returns sheet is unavailable' using errcode = '23514';
    end if;
    new.list_id := destination_id;
    new.sheet_origin_list_id := old.list_id;
    new.completed := true;
    new.timer_started_at := null;
    select coalesce(max(t.position), 0) + 1 into new.position
      from public.tasks t where t.list_id = destination_id;

  elsif old_role = 'completed' and old.completed
     and (not new.completed or new.list_id is distinct from old.list_id) then
    select l.sheet_role into origin_role from public.lists l
      where l.id = old.sheet_origin_list_id
        and l.owner_user_id = old_owner and l.view_mode = 'sheet';
    if origin_role not in ('returns', 'service') or origin_role is null
       or (new.list_id is distinct from old.list_id
           and new.list_id is distinct from old.sheet_origin_list_id) then
      raise exception 'Original returns sheet is unavailable' using errcode = '23514';
    end if;
    new.list_id := old.sheet_origin_list_id;
    new.sheet_origin_list_id := null;
    new.completed := false;
    new.timer_started_at := coalesce(new.timer_started_at, now());
    select coalesce(max(t.position), 0) + 1 into new.position
      from public.tasks t where t.list_id = new.list_id;
  end if;

  return new;
end;
$$;

revoke all on function public.route_completed_sheet_return() from public, anon, authenticated;

create trigger route_completed_sheet_return_before_update
  before update of completed, list_id on public.tasks
  for each row execute function public.route_completed_sheet_return();

-- Configure the three existing sheets only when they belong to the same owner.
with trio as (
  select owner_user_id from public.lists
  where name in ('ΕΠΙΣΤΡΟΦΕΣ', 'ΕΠΙΣΤΡΟΦΕΣ - SERVICE - ΕΓΓΥΗΣΕΙΣ', 'ΕΠΙΣΤΡΟΦΕΣ - ΟΛΟΚΛΗΡΩΜΕΝΑ')
  group by owner_user_id having count(distinct name) = 3
)
update public.lists l set
  sheet_role = case l.name
    when 'ΕΠΙΣΤΡΟΦΕΣ' then 'returns'
    when 'ΕΠΙΣΤΡΟΦΕΣ - SERVICE - ΕΓΓΥΗΣΕΙΣ' then 'service'
    else 'completed' end,
  view_mode = 'sheet'
from trio where l.owner_user_id = trio.owner_user_id
  and l.name in ('ΕΠΙΣΤΡΟΦΕΣ', 'ΕΠΙΣΤΡΟΦΕΣ - SERVICE - ΕΓΓΥΗΣΕΙΣ', 'ΕΠΙΣΤΡΟΦΕΣ - ΟΛΟΚΛΗΡΩΜΕΝΑ');

-- The existing editors of either source must be able to view and edit the destination
-- so its SELECT and UPDATE row-level policies permit the move.
insert into public.list_members (list_id, user_id, role)
select distinct destination.id, member.user_id, 'editor'
from public.lists destination
join public.lists source on source.owner_user_id = destination.owner_user_id
  and source.sheet_role in ('returns', 'service')
join public.list_members member on member.list_id = source.id and member.role = 'editor'
where destination.sheet_role = 'completed'
on conflict (list_id, user_id) do nothing;
