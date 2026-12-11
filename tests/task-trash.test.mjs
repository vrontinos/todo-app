import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const migration = fs.readFileSync(new URL('../supabase/migrations/20261211180936_add_task_trash_and_restore.sql', import.meta.url), 'utf8')
const app = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')

test('all task deletion paths use a checked tombstone RPC and hide trashed rows', () => {
  assert.match(migration, /revoke delete on public\.tasks from anon, authenticated/i)
  assert.match(migration, /create or replace function public\.delete_tasks_atomic[\s\S]*security definer[\s\S]*auth\.uid\(\)/i)
  assert.match(migration, /update public\.tasks as task[\s\S]*set deleted_at = now\(\)[\s\S]*task\.deleted_at is null/i)
  assert.match(migration, /update public\.tasks as task[\s\S]*lm\.role in \('owner', 'editor'\)/i)
  assert.match(migration, /v_deleted_count <> v_requested_count/i)
  assert.match(migration, /alter policy tasks_select_for_accessible_lists[\s\S]*deleted_at is null/i)
  assert.match(app, /async function handleDeleteOneTask[\s\S]*supabase\.rpc\('delete_tasks_atomic'/)
  assert.doesNotMatch(app, /from\('tasks'\)\.delete\(\)/)
  assert.match(app, /async function fetchAllTasks[\s\S]*\.is\('deleted_at', null\)/)
  assert.match(app, /async function fetchTasks\([\s\S]*\.is\('deleted_at', null\)/)
  const taskRealtime = app.split('function applyTaskRealtimePayload(payload) {')[1].split('function handleSelectList(')[0]
  assert.match(taskRealtime, /if \(eventType === 'DELETE' \|\| newRow\?\.deleted_at\)/)
})

test('trash and restore are scoped to list access and preserve dependent notes until purge', () => {
  assert.match(migration, /create function public\.list_trashed_tasks[\s\S]*security definer[\s\S]*auth\.uid\(\)/i)
  assert.match(migration, /create function public\.restore_trashed_task[\s\S]*security definer[\s\S]*lm\.role in \('owner', 'editor'\)/i)
  assert.match(migration, /revoke all on function public\.restore_trashed_task\(bigint\) from public, anon/i)
  assert.match(migration, /purge_trashed_tasks_30_days[\s\S]*delete from public\.tasks where deleted_at < now\(\) - interval '30 days'/i)
  assert.match(app, /Κάδος εργασιών/)
  assert.match(app, /supabase\.rpc\('restore_trashed_task'/)
})
