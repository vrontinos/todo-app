import test from 'node:test'
import assert from 'node:assert/strict'
import { formatSheetDate, parseSheetDateInput } from '../src/sheetDate.js'
import { sortSheetTasks } from '../src/sheetSort.js'

test('compact dates display as day/month/two-digit year and save in sortable ISO form', () => {
  assert.equal(formatSheetDate('2026-02-02'), '02/02/26')
  assert.equal(parseSheetDateInput('02/02/26'), '2026-02-02')
  assert.equal(parseSheetDateInput('2/2/2026'), '2026-02-02')
  assert.equal(parseSheetDateInput('2026-02-02'), '2026-02-02')
  assert.equal(parseSheetDateInput(''), null)

  const rows = [
    { id: 1, position: 1, sheet_date: parseSheetDateInput('10/12/26') },
    { id: 2, position: 2, sheet_date: parseSheetDateInput('02/02/26') },
  ]
  assert.deepEqual(sortSheetTasks(rows, 'date-asc').map((row) => row.id), [2, 1])
})

test('impossible dates cannot replace a saved date', () => {
  assert.throws(() => parseSheetDateInput('31/02/26'), /δεν είναι έγκυρη/)
  assert.throws(() => parseSheetDateInput('02/02'), /ηη\/μμ\/εε/)
})
