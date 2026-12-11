-- Store only the Storage path in Postgres. Image bytes live in a private bucket.
create extension if not exists pg_net;

alter table public.task_notes add column image_path text;

alter table public.task_notes add constraint task_notes_image_path_format
  check (image_path is null or (
    split_part(image_path, '/', 1) = task_id::text
    and image_path ~ '^[0-9]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$'
  ));

create unique index task_notes_image_path_unique
  on public.task_notes (image_path) where image_path is not null;

-- A durable queue survives deletion through a task/list cascade or the SoftOne trigger.
-- Storage objects must only be removed through the Storage API, never SQL DELETE.
create table public.note_image_cleanup_queue (
  id bigint generated always as identity primary key,
  path text not null unique,
  created_at timestamptz not null default now()
);
alter table public.note_image_cleanup_queue enable row level security;
revoke all on public.note_image_cleanup_queue from public, anon, authenticated;
grant select, delete on public.note_image_cleanup_queue to service_role;

create schema if not exists note_image_internal;

create function note_image_internal.queue_note_image_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if old.image_path is not null then
      insert into public.note_image_cleanup_queue (path)
      values (old.image_path) on conflict (path) do nothing;
    end if;
    return old;
  end if;

  if old.image_path is distinct from new.image_path and old.image_path is not null then
    insert into public.note_image_cleanup_queue (path)
    values (old.image_path) on conflict (path) do nothing;
  end if;
  return new;
end;
$$;
revoke all on function note_image_internal.queue_note_image_cleanup() from public, anon, authenticated;

create trigger queue_note_image_cleanup
after delete or update of image_path on public.task_notes
for each row execute function note_image_internal.queue_note_image_cleanup();

-- The worker can also recover uploads abandoned before their note was saved.
create function public.pending_note_image_cleanup(p_limit integer default 100)
returns table (path text, queue_id bigint)
language sql
security invoker
set search_path = ''
as $$
  select candidates.path, candidates.queue_id from (
    select q.path, q.id as queue_id, q.created_at
    from public.note_image_cleanup_queue q
    where not exists (
      select 1 from public.task_notes n where n.image_path = q.path
    )
    union all
    select o.name as path, null::bigint as queue_id, o.created_at
    from storage.objects o
    where o.bucket_id = 'task-note-images'
      and o.created_at < now() - interval '2 hours'
      and not exists (
        select 1 from public.task_notes n where n.image_path = o.name
      )
      and not exists (
        select 1 from public.note_image_cleanup_queue q where q.path = o.name
      )
  ) candidates
  order by candidates.created_at
  limit least(greatest(coalesce(p_limit, 100), 1), 100);
$$;
revoke all on function public.pending_note_image_cleanup(integer) from public, anon, authenticated;
grant execute on function public.pending_note_image_cleanup(integer) to service_role;

create policy task_note_images_insert on storage.objects for insert to authenticated
with check (
  bucket_id = 'task-note-images'
  and name ~ '^[0-9]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$'
  and exists (
    select 1 from public.tasks t join public.lists l on l.id = t.list_id
    where t.id::text = split_part(name, '/', 1)
      and (l.owner_user_id = (select auth.uid()) or exists (
        select 1 from public.list_members lm
        where lm.list_id = l.id and lm.user_id = (select auth.uid())
          and lm.role in ('owner', 'editor')
      ))
  )
);

create policy task_note_images_read on storage.objects for select to authenticated
using (
  bucket_id = 'task-note-images'
  and (
    exists (select 1 from public.task_notes n where n.image_path = name)
    or (owner_id = (select auth.uid())::text
      and not exists (select 1 from public.task_notes n where n.image_path = name))
  )
);

-- The uploader can clean a failed upload; linked images are removed by the worker.
create policy task_note_images_remove_abandoned on storage.objects for delete to authenticated
using (
  bucket_id = 'task-note-images'
  and owner_id = (select auth.uid())::text
  and not exists (
    select 1 from public.task_notes n where n.image_path = name
  )
);
