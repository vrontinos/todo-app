-- The unqualified name inside the joined lists subquery resolves to lists.name.
-- Match the task ID against the Storage object's path instead.
alter policy task_note_images_insert on storage.objects
with check (
  bucket_id = 'task-note-images'
  and storage.objects.name ~ '^[0-9]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$'
  and exists (
    select 1 from public.tasks t join public.lists l on l.id = t.list_id
    where t.id::text = split_part(storage.objects.name, '/', 1)
      and (l.owner_user_id = (select auth.uid()) or exists (
        select 1 from public.list_members lm
        where lm.list_id = l.id and lm.user_id = (select auth.uid())
          and lm.role in ('owner', 'editor')
      ))
  )
);
