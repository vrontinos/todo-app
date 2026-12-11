-- Existing lists keep their current task cards. A sheet list reuses tasks and
-- task_notes, including their existing RLS and image cleanup on cascade.
alter table public.lists
  add column view_mode text not null default 'standard'
    check (view_mode in ('standard', 'sheet'));

alter table public.tasks
  add column sheet_date date,
  add column sheet_customer_code text,
  add column sheet_customer_name text,
  add column sheet_contact text,
  add column sheet_reason text,
  add column sheet_action text,
  add column sheet_observations text,
  add column sheet_row_color text not null default 'none'
    check (sheet_row_color in ('none', 'yellow', 'green', 'dark-green'));
