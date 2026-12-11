import test from 'node:test'
import assert from 'node:assert/strict'
import { getLocalSheetDate, getMissingCompletionStaff, getSheetCompletionRoute, groupCompletedSheetTasks } from '../src/sheetCompletion.js'

const owner = 'owner-one'
const lists = [
  { id: 52, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'returns' },
  { id: 53, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'service' },
  { id: 54, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'completed' },
  { id: 8, owner_user_id: owner, view_mode: 'standard', sheet_role: null },
  { id: 64, owner_user_id: 'other-owner', view_mode: 'sheet', sheet_role: 'completed' },
]

test('both return sheets move to the same completed sheet and keep their origin', () => {
  assert.deepEqual(getSheetCompletionRoute({ list_id: 52, completed: false }, lists), {
    targetListId: 54, originListId: 52, completed: true,
  })
  assert.deepEqual(getSheetCompletionRoute({ list_id: 53, completed: false }, lists), {
    targetListId: 54, originListId: 53, completed: true,
  })
  assert.deepEqual(getSheetCompletionRoute({ list_id: 54, completed: true, sheet_origin_list_id: 53 }, lists), {
    targetListId: 53, originListId: null, completed: false,
  })
  assert.equal(getSheetCompletionRoute({ list_id: 8, completed: false }, lists), null)
  assert.equal(getSheetCompletionRoute({ list_id: 54, completed: true, sheet_origin_list_id: 999 }, lists), null)
  assert.equal(getSheetCompletionRoute({ list_id: 52, completed: false }, lists.filter((list) => list.id !== 54)), null)
})

test('completed rows retain separate numbering groups irrespective of sort order', () => {
  const rows = [
    { id: 3, sheet_origin_list_id: 53 },
    { id: 1, sheet_origin_list_id: 52 },
    { id: 2, sheet_origin_list_id: 52 },
  ]
  const groups = groupCompletedSheetTasks(rows, lists, owner)
  assert.deepEqual(groups.map((group) => group.title), ['Επιστροφές', 'Service / Εγγυήσεις'])
  assert.deepEqual(groups.map((group) => group.tasks.map((task) => task.id)), [[1, 2], [3]])
})

test('a return needs both staff names before completion', () => {
  assert.deepEqual(getMissingCompletionStaff({ sheet_contact: '', sheet_completed_by: null }),
    ['Ποιος μίλησε', 'Ποιος ολοκλήρωσε'])
  assert.deepEqual(getMissingCompletionStaff({ sheet_contact: ' ΕΙΡΗΝΗ ', sheet_completed_by: '  ' }),
    ['Ποιος ολοκλήρωσε'])
  assert.deepEqual(getMissingCompletionStaff({ sheet_contact: 'ΕΙΡΗΝΗ', sheet_completed_by: 'ΚΩΣΤΑΣ' }), [])
})

test('new sheet rows use the device calendar day, including month boundaries', () => {
  assert.equal(getLocalSheetDate(new Date(2026, 11, 11, 23, 59)), '2026-12-11')
  assert.equal(getLocalSheetDate(new Date(2027, 0, 1, 0, 1)), '2027-01-01')
})
