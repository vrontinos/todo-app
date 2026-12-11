-- Keep the original image_path for older web/Windows clients. Additional paths
-- are tiny metadata; image bytes stay in the private Storage bucket.
alter table public.task_notes
  add column image_paths text[] not null default '{}'::text[];

create index task_notes_image_paths_gin on public.task_notes using gin (image_paths);

create function note_image_internal.validate_task_note_images()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_path text;
  v_seen text[] := '{}'::text[];
begin
  if cardinality(new.image_paths) + (new.image_path is not null)::integer > 20 then
    raise exception 'Μέχρι 20 εικόνες ανά σημείωση.';
  end if;

  foreach v_path in array new.image_paths loop
    if v_path is null
      or v_path !~ '^[0-9]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](jpg|png|webp|gif)$'
      or split_part(v_path, '/', 1) <> new.task_id::text
      or v_path = new.image_path
      or v_path = any(v_seen) then
      raise exception 'Μη έγκυρη διαδρομή εικόνας σημείωσης.';
    end if;
    v_seen := array_append(v_seen, v_path);
  end loop;

  return new;
end;
$$;
revoke all on function note_image_internal.validate_task_note_images() from public, anon, authenticated;

create trigger validate_task_note_images
before insert or update of image_path, image_paths, task_id on public.task_notes
for each row execute function note_image_internal.validate_task_note_images();

-- A single row update appends a batch atomically, even if two clients add images
-- at the same time. Existing update RLS policies enforce list edit access.
create function public.append_task_note_images(p_note_id bigint, p_paths text[])
returns public.task_notes
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_note public.task_notes;
begin
  if p_paths is null or cardinality(p_paths) = 0 then
    raise exception 'Δεν επιλέχθηκαν εικόνες.';
  end if;

  update public.task_notes n
  set image_path = coalesce(n.image_path, p_paths[1]),
      image_paths = n.image_paths || case
        when n.image_path is null and cardinality(p_paths) > 1
          then p_paths[2:cardinality(p_paths)]
        when n.image_path is null then '{}'::text[]
        else p_paths
      end,
      updated_by = (select auth.uid()),
      updated_at = now()
  where n.id = p_note_id
    and cardinality(n.image_paths)
      + case when n.image_path is null then 0 else 1 end
      + cardinality(p_paths) <= 20
  returning n.* into v_note;

  if not found then
    raise exception 'Δεν βρέθηκε επεξεργάσιμη σημείωση ή ξεπεράστηκε το όριο 20 εικόνων.';
  end if;
  return v_note;
end;
$$;
revoke all on function public.append_task_note_images(bigint, text[]) from public, anon;
grant execute on function public.append_task_note_images(bigint, text[]) to authenticated;

create function public.remove_task_note_image(p_note_id bigint, p_path text)
returns public.task_notes
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_note public.task_notes;
begin
  select * into v_note from public.task_notes where id = p_note_id for update;
  if not found then
    raise exception 'Δεν βρέθηκε η σημείωση.';
  end if;

  if v_note.image_path = p_path then
    update public.task_notes n
    set image_path = case when cardinality(n.image_paths) > 0 then n.image_paths[1] else null end,
        image_paths = case when cardinality(n.image_paths) > 1
          then n.image_paths[2:cardinality(n.image_paths)] else '{}'::text[] end,
        updated_by = (select auth.uid()),
        updated_at = now()
    where n.id = p_note_id
    returning n.* into v_note;
  elsif v_note.image_paths @> array[p_path] then
    update public.task_notes n
    set image_paths = array_remove(n.image_paths, p_path),
        updated_by = (select auth.uid()),
        updated_at = now()
    where n.id = p_note_id
    returning n.* into v_note;
  else
    raise exception 'Η εικόνα δεν ανήκει στη σημείωση.';
  end if;

  if not found then
    raise exception 'Δεν επιτρέπεται η αλλαγή της σημείωσης.';
  end if;
  return v_note;
end;
$$;
revoke all on function public.remove_task_note_image(bigint, text) from public, anon;
grant execute on function public.remove_task_note_image(bigint, text) to authenticated;

-- Queue every removed path, including cascaded note/task/list deletes. Moving an
-- extra image into the original image_path slot must keep that object alive.
create or replace function note_image_internal.queue_note_image_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.note_image_cleanup_queue (path)
    select distinct p.path
    from unnest(array_prepend(old.image_path, old.image_paths)) as p(path)
    where p.path is not null
    on conflict (path) do nothing;
    return old;
  end if;

  insert into public.note_image_cleanup_queue (path)
  select distinct p.path
  from unnest(array_prepend(old.image_path, old.image_paths)) as p(path)
  where p.path is not null
    and p.path is distinct from new.image_path
    and not (new.image_paths @> array[p.path])
  on conflict (path) do nothing;
  return new;
end;
$$;

drop trigger queue_note_image_cleanup on public.task_notes;
create trigger queue_note_image_cleanup
after delete or update of image_path, image_paths on public.task_notes
for each row execute function note_image_internal.queue_note_image_cleanup();

create or replace function public.pending_note_image_cleanup(p_limit integer default 100)
returns table (path text, queue_id bigint)
language sql
security invoker
set search_path = ''
as $$
  select candidates.path, candidates.queue_id from (
    select q.path, q.id as queue_id, q.created_at
    from public.note_image_cleanup_queue q
    where not exists (
      select 1 from public.task_notes n
      where n.image_path = q.path or n.image_paths @> array[q.path]
    )
    union all
    select o.name as path, null::bigint as queue_id, o.created_at
    from storage.objects o
    where o.bucket_id = 'task-note-images'
      and o.created_at < now() - interval '2 hours'
      and not exists (
        select 1 from public.task_notes n
        where n.image_path = o.name or n.image_paths @> array[o.name]
      )
      and not exists (
        select 1 from public.note_image_cleanup_queue q where q.path = o.name
      )
  ) candidates
  order by candidates.created_at
  limit least(greatest(coalesce(p_limit, 100), 1), 100);
$$;

alter policy task_note_images_read on storage.objects
using (
  bucket_id = 'task-note-images'
  and (
    exists (
      select 1 from public.task_notes n
      where n.image_path = storage.objects.name
         or n.image_paths @> array[storage.objects.name]
    )
    or (owner_id = (select auth.uid())::text
      and not exists (
        select 1 from public.task_notes n
        where n.image_path = storage.objects.name
           or n.image_paths @> array[storage.objects.name]
      ))
  )
);

alter policy task_note_images_remove_abandoned on storage.objects
using (
  bucket_id = 'task-note-images'
  and owner_id = (select auth.uid())::text
  and not exists (
    select 1 from public.task_notes n
    where n.image_path = storage.objects.name
       or n.image_paths @> array[storage.objects.name]
  )
);
