import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const initialMigration = fs.readFileSync(new URL('../supabase/migrations/20261211180936_add_task_trash_and_restore.sql', import.meta.url), 'utf8')
const migration = fs.readFileSync(new URL('../supabase/migrations/20261211184634_limit_task_trash_to_return_sheets.sql', import.meta.url), 'utf8')
const app = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const sheet = fs.readFileSync(new URL('../src/SheetTaskTable.jsx', import.meta.url), 'utf8')

test('only return sheets use the trash; ordinary tasks are deleted in the same atomic RPC', () => {
  assert.match(initialMigration, /revoke delete on public\.tasks from anon, authenticated/i)
  assert.match(migration, /create or replace function public\.delete_tasks_atomic[\s\S]*security definer[\s\S]*auth\.uid\(\)/i)
  assert.match(migration, /update public\.tasks as task[\s\S]*l\.sheet_role in \('returns', 'service', 'completed'\)/i)
  assert.match(migration, /delete from public\.tasks as task[\s\S]*l\.sheet_role is null or l\.sheet_role not in/i)
  assert.match(migration, /update public\.tasks as task[\s\S]*lm\.role in \('owner', 'editor'\)/i)
  assert.match(migration, /v_trashed_count \+ v_deleted_count <> v_requested_count/i)
  assert.match(initialMigration, /alter policy tasks_select_for_accessible_lists[\s\S]*deleted_at is null/i)
  assert.match(app, /async function handleDeleteOneTask[\s\S]*supabase\.rpc\('delete_tasks_atomic'/)
  assert.doesNotMatch(app, /from\('tasks'\)\.delete\(\)/)
  assert.match(app, /async function fetchAllTasks[\s\S]*\.is\('deleted_at', null\)/)
  assert.match(app, /async function fetchTasks\([\s\S]*\.is\('deleted_at', null\)/)
  const taskRealtime = app.split('function applyTaskRealtimePayload(payload) {')[1].split('function handleSelectList(')[0]
  assert.match(taskRealtime, /if \(eventType === 'DELETE' \|\| newRow\?\.deleted_at\)/)
})

test('each returns sheet has its own trash next to Excel export, and restore stays scoped', () => {
  assert.match(migration, /create function public\.list_trashed_tasks_for_list[\s\S]*t\.list_id = p_list_id[\s\S]*l\.sheet_role in \('returns', 'service', 'completed'\)/i)
  assert.match(migration, /create or replace function public\.restore_trashed_task[\s\S]*l\.sheet_role in \('returns', 'service', 'completed'\)/i)
  assert.match(migration, /revoke all on function public\.restore_trashed_task\(bigint\) from public, anon/i)
  assert.match(initialMigration, /purge_trashed_tasks_30_days[\s\S]*delete from public\.tasks where deleted_at < now\(\) - interval '30 days'/i)
  assert.match(app, /supabase\.rpc\('list_trashed_tasks_for_list'[\s\S]*p_list_id: listId/)
  assert.match(app, /onOpenTrash=\{TRASH_SHEET_ROLES\.includes\(selectedListDetails\?\.sheet_role\)/)
  assert.match(sheet, /Εξαγωγή Excel[\s\S]{0,180}onOpenTrash[\s\S]{0,170}>Κάδος</)
  assert.match(app, /supabase\.rpc\('restore_trashed_task'/)
})
