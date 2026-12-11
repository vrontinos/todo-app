import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSheetContactName, sortSheetTasks } from '../src/sheetSort.js'

const rows = [
  { id: 1, position: 1, sheet_date: '2026-12-11', sheet_customer_name: 'Ζήνων' },
  { id: 2, position: 2, sheet_date: '2026-12-01', sheet_customer_name: 'Άννα' },
  { id: 3, position: 3, sheet_date: null, sheet_customer_name: null },
  { id: 4, position: 4, sheet_date: '2026-12-01', sheet_customer_name: 'Αννα' },
]

test('date and customer name sorting keeps empty new rows last and ties stable', () => {
  assert.deepEqual(sortSheetTasks(rows, 'date-asc').map((row) => row.id), [2, 4, 1, 3])
  assert.deepEqual(sortSheetTasks(rows, 'date-desc').map((row) => row.id), [1, 2, 4, 3])
  assert.deepEqual(sortSheetTasks(rows, 'name-asc').map((row) => row.id), [2, 4, 1, 3])
  assert.deepEqual(sortSheetTasks(rows, 'name-desc').map((row) => row.id), [1, 2, 4, 3])
  assert.deepEqual(sortSheetTasks(rows).map((row) => row.id), [1, 2, 3, 4])
  assert.equal(rows[0].id, 1)
})

test('new staff choices normalize casing, accents and spacing', () => {
  assert.equal(normalizeSheetContactName('  ειρήνη  '), 'ΕΙΡΗΝΗ')
  assert.equal(normalizeSheetContactName('νέα   υπεύθυνη'), 'ΝΕΑ ΥΠΕΥΘΥΝΗ')
})
