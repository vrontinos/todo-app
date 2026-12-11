import test from 'node:test'
import assert from 'node:assert/strict'
import { groupSheetStaff, normalizeSheetContactName, sortSheetTasks } from '../src/sheetSort.js'

const rows = [
  { id: 3, created_at: '2026-12-11T12:01:00Z', position: 1, sheet_date: '2026-01-01' },
  { id: 2, created_at: '2026-12-11T12:00:00Z', position: 3, sheet_date: '2026-12-11' },
  { id: 1, created_at: '2026-12-11T12:00:00Z', position: 2, sheet_date: '2026-12-12' },
  { id: 4, created_at: '2026-12-11T12:02:00Z', position: 4, sheet_date: null },
]

test('sheet rows stay in creation-time order even when dates or positions differ', () => {
  assert.deepEqual(sortSheetTasks(rows).map((row) => row.id), [1, 2, 3, 4])
  assert.equal(rows[0].id, 3)
})

test('new staff choices normalize casing, accents and spacing', () => {
  assert.equal(normalizeSheetContactName('  ειρήνη  '), 'ΕΙΡΗΝΗ')
  assert.equal(normalizeSheetContactName('νέα   υπεύθυνη'), 'ΝΕΑ ΥΠΕΥΘΥΝΗ')
})

test('contact and completion departments use independent saved choices', () => {
  assert.deepEqual(groupSheetStaff([
    { staff_role: 'contact', name: 'ΕΙΡΗΝΗ' },
    { staff_role: 'completion', name: 'ΧΑΡΙΝΟΣ' },
    { staff_role: 'completion', name: 'ΕΙΡΗΝΗ' },
  ]), { contact: ['ΕΙΡΗΝΗ'], completion: ['ΧΑΡΙΝΟΣ', 'ΕΙΡΗΝΗ'] })
})
