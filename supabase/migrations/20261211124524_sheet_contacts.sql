-- Staff choices are shared by the owner's sheet lists. Task rows keep their
-- current text value, so removing a choice later would not erase history.
create table public.sheet_contacts (
  id bigint generated always as identity primary key,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (name = btrim(name) and char_length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

create unique index sheet_contacts_owner_name_key
  on public.sheet_contacts (owner_user_id, lower(name));

alter table public.sheet_contacts enable row level security;
revoke all on public.sheet_contacts from anon, authenticated;
grant select, insert on public.sheet_contacts to authenticated;
revoke all on sequence public.sheet_contacts_id_seq from anon, authenticated;
grant usage, select on sequence public.sheet_contacts_id_seq to authenticated;

create policy sheet_contacts_read on public.sheet_contacts
  for select to authenticated using (
    owner_user_id = (select auth.uid())
    or exists (
      select 1 from public.lists l
      join public.list_members lm on lm.list_id = l.id
      where l.owner_user_id = sheet_contacts.owner_user_id
        and l.view_mode = 'sheet'
        and lm.user_id = (select auth.uid())
    )
  );

create policy sheet_contacts_add on public.sheet_contacts
  for insert to authenticated with check (
    owner_user_id = (select auth.uid())
    or exists (
      select 1 from public.lists l
      join public.list_members lm on lm.list_id = l.id
      where l.owner_user_id = sheet_contacts.owner_user_id
        and l.view_mode = 'sheet'
        and lm.user_id = (select auth.uid())
        and lm.role in ('owner', 'editor')
    )
  );
