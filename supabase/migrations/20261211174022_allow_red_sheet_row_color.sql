-- Keep the existing sheet colors and allow a red row highlight.
alter table public.tasks
  drop constraint tasks_sheet_row_color_check;

alter table public.tasks
  add constraint tasks_sheet_row_color_check
  check (sheet_row_color in ('none', 'yellow', 'green', 'dark-green', 'red'));
