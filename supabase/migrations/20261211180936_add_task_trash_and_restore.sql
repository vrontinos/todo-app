-- Keep deleted tasks, notes and their image references for 30 days.
-- The column already exists, but older clients used a permanent DELETE.
create index if not exists tasks_deleted_at_trash_idx
  on public.tasks (deleted_at desc, id desc)
  where deleted_at is not null;

alter policy tasks_select_for_accessible_lists on public.tasks using (
  deleted_at is null and exists (
    select 1 from public.lists l
    where l.id = tasks.list_id
      and (
        l.owner_user_id = (select auth.uid())
        or exists (
          select 1 from public.list_members lm
          where lm.list_id = l.id and lm.user_id = (select auth.uid())
        )
      )
  )
);

-- Prevent older clients from bypassing the trash with a direct table DELETE.
revoke delete on public.tasks from anon, authenticated;

create or replace function public.delete_tasks_atomic(p_task_ids bigint[])
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_requested_count bigint;
  v_distinct_count bigint;
  v_deleted_count bigint;
begin
  if (select auth.uid()) is null then
    raise exception 'Not authorized to trash tasks' using errcode = '42501';
  end if;

  if p_task_ids is null or cardinality(p_task_ids) = 0 then
    raise exception 'p_task_ids must contain at least one task id'
      using errcode = '22023';
  end if;

  if array_position(p_task_ids, null) is not null then
    raise exception 'p_task_ids must not contain null values'
      using errcode = '22023';
  end if;

  v_requested_count := cardinality(p_task_ids);
  select count(distinct requested.id)::bigint into v_distinct_count
  from unnest(p_task_ids) as requested(id);

  if v_distinct_count <> v_requested_count then
    raise exception 'p_task_ids must not contain duplicate values'
      using errcode = '22023';
  end if;

  update public.tasks as task
  set deleted_at = now(), updated_at = now(), updated_by = (select auth.uid())
  where task.id = any (p_task_ids) and task.deleted_at is null
    and exists (
      select 1 from public.lists l
      where l.id = task.list_id and (
        l.owner_user_id = (select auth.uid())
        or exists (
          select 1 from public.list_members lm
          where lm.list_id = l.id and lm.user_id = (select auth.uid())
            and lm.role in ('owner', 'editor')
        )
      )
    );

  get diagnostics v_deleted_count = row_count;
  if v_deleted_count <> v_requested_count then
    raise exception 'bulk task delete rejected: requested %, deleted %',
      v_requested_count, v_deleted_count using errcode = '42501';
  end if;

  return v_deleted_count;
end;
$$;

revoke all on function public.delete_tasks_atomic(bigint[]) from public;
revoke execute on function public.delete_tasks_atomic(bigint[]) from anon;
grant execute on function public.delete_tasks_atomic(bigint[]) to authenticated;

-- These two functions check membership explicitly because the normal SELECT
-- policy intentionally hides trashed rows from all task and note queries.
create function public.list_trashed_tasks(p_limit integer default 50, p_offset integer default 0)
returns table (
  task_id bigint,
  title text,
  list_id bigint,
  list_name text,
  deleted_at timestamptz,
  can_restore boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select t.id, t.title, t.list_id, l.name, t.deleted_at,
    (l.owner_user_id = (select auth.uid()) or exists (
      select 1 from public.list_members lm
      where lm.list_id = l.id and lm.user_id = (select auth.uid())
        and lm.role in ('owner', 'editor')
    )) as can_restore
  from public.tasks t
  join public.lists l on l.id = t.list_id
  where t.deleted_at is not null
    and (select auth.uid()) is not null
    and (
      l.owner_user_id = (select auth.uid())
      or exists (
        select 1 from public.list_members lm
        where lm.list_id = l.id and lm.user_id = (select auth.uid())
      )
    )
  order by t.deleted_at desc, t.id desc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

revoke all on function public.list_trashed_tasks(integer, integer) from public, anon;
grant execute on function public.list_trashed_tasks(integer, integer) to authenticated;

create function public.restore_trashed_task(p_task_id bigint)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_list_id bigint;
begin
  if (select auth.uid()) is null or p_task_id is null then
    raise exception 'Not authorized to restore this task' using errcode = '42501';
  end if;

  select t.list_id into v_list_id from public.tasks t
  where t.id = p_task_id and t.deleted_at is not null
  for update;

  if v_list_id is null or not exists (
    select 1 from public.lists l
    where l.id = v_list_id
      and (
        l.owner_user_id = (select auth.uid())
        or exists (
          select 1 from public.list_members lm
          where lm.list_id = l.id and lm.user_id = (select auth.uid())
            and lm.role in ('owner', 'editor')
        )
      )
  ) then
    raise exception 'Not authorized to restore this task' using errcode = '42501';
  end if;

  update public.tasks set deleted_at = null, updated_at = now(),
    updated_by = (select auth.uid())
  where id = p_task_id and deleted_at is not null;

  return p_task_id;
end;
$$;

revoke all on function public.restore_trashed_task(bigint) from public, anon;
grant execute on function public.restore_trashed_task(bigint) to authenticated;

-- The existing note DELETE trigger queues image files; the minute cleanup
-- worker removes them after the task and its notes are purged by cascade.
select cron.schedule(
  'purge_trashed_tasks_30_days', '15 2 * * *',
  $$delete from public.tasks where deleted_at < now() - interval '30 days';$$
);
