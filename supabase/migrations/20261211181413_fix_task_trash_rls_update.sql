-- Bypass the post-update SELECT policy only after verifying each task belongs to an editable list.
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

