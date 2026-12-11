-- Source rows may remain in progress with empty staff fields. A completed return
-- has an origin set by the routing trigger and must record both people.
alter table public.tasks add column sheet_completed_by text;

alter table public.tasks add constraint tasks_completed_return_staff_required
  check (
    not (completed and sheet_origin_list_id is not null)
    or (
      length(btrim(coalesce(sheet_contact, ''))) > 0
      and length(btrim(coalesce(sheet_completed_by, ''))) > 0
    )
  );
