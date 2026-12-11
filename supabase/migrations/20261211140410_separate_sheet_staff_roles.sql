-- Choices belong to two departments. Existing choices start as contact staff;
-- saved completion values are copied into their own role without changing tasks.
alter table public.sheet_contacts
  add column staff_role text not null default 'contact'
    check (staff_role in ('contact', 'completion'));

drop index public.sheet_contacts_owner_name_key;
create unique index sheet_contacts_owner_role_name_key
  on public.sheet_contacts (owner_user_id, staff_role, lower(name));

insert into public.sheet_contacts (owner_user_id, name, staff_role)
select distinct l.owner_user_id, btrim(t.sheet_completed_by), 'completion'
from public.tasks t
join public.lists l on l.id = t.list_id
where l.view_mode = 'sheet'
  and nullif(btrim(t.sheet_completed_by), '') is not null
on conflict do nothing;

-- A name used exclusively by the completion department no longer appears
-- among contact choices. Row text remains unchanged in either department.
delete from public.sheet_contacts c
where c.staff_role = 'contact'
  and exists (
    select 1 from public.tasks t
    join public.lists l on l.id = t.list_id
    where l.owner_user_id = c.owner_user_id and l.view_mode = 'sheet'
      and lower(btrim(t.sheet_completed_by)) = lower(c.name)
  )
  and not exists (
    select 1 from public.tasks t
    join public.lists l on l.id = t.list_id
    where l.owner_user_id = c.owner_user_id and l.view_mode = 'sheet'
      and lower(btrim(t.sheet_contact)) = lower(c.name)
  );
