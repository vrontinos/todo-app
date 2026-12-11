import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { getSheetExportLists, buildSheetExportWorkbook, SHEET_EXPORT_TABS } from '../src/sheetExport.js'
import { parseSheetWorksheet } from '../src/sheetImport.js'

const owner = 'owner-one'
const lists = [
  { id: 11, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'returns' },
  { id: 12, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'service' },
  { id: 13, owner_user_id: owner, view_mode: 'sheet', sheet_role: 'completed' },
  { id: 21, owner_user_id: 'other-owner', view_mode: 'sheet', sheet_role: 'returns' },
]

test('exports all three roles in order, preserving values, notes, highlights and completed sections', async () => {
  const trio = getSheetExportLists([lists[1], lists[3], lists[2], lists[0]], owner)
  assert.deepEqual(trio.map((list) => list.id), [11, 12, 13])
  const tasks = [
    { id: 2, list_id: 11, created_at: '2026-12-11T12:00:00Z', sheet_date: '2026-12-11',
      sheet_customer_code: 'R-00351234567890', sheet_customer_name: 'Μαρία', sheet_contact: 'ΕΙΡΗΝΗ',
      sheet_reason: 'Λόγος', sheet_action: 'Ενέργεια', sheet_row_color: 'red' },
    { id: 1, list_id: 11, created_at: '2026-12-11T11:00:00Z', sheet_customer_code: 'R-1',
      sheet_contact: 'ΚΩΣΤΑΣ', sheet_row_color: 'yellow' },
    { id: 3, list_id: 12, created_at: '2026-12-11T10:00:00Z', sheet_customer_code: 'R-3',
      sheet_contact: 'ΔΑΝΟΣ', sheet_row_color: 'dark-green' },
    { id: 5, list_id: 13, sheet_origin_list_id: 12, completed: true, created_at: '2026-12-11T14:00:00Z',
      sheet_customer_code: 'R-5', sheet_contact: 'ΣΩΤΗΡΙΑ', sheet_completed_by: 'ΜΠΑΛΑΡΗΣ' },
    { id: 4, list_id: 13, sheet_origin_list_id: 11, completed: true, created_at: '2026-12-11T13:00:00Z',
      sheet_customer_code: 'R-4', sheet_contact: 'ΕΙΡΗΝΗ', sheet_completed_by: 'ΧΑΡΙΝΟΣ' },
    { id: 99, list_id: 21, sheet_customer_code: 'OTHER' },
  ]
  const notes = [{ task_id: 2, content: 'Ελέγχθηκε', image_path: '2/photo.jpg', image_paths: ['2/second.jpg'] }]
  const workbook = await buildSheetExportWorkbook(trio, tasks, notes)
  const reread = new ExcelJS.Workbook()
  await reread.xlsx.load(await workbook.xlsx.writeBuffer())
  assert.deepEqual(reread.worksheets.map((sheet) => sheet.name), SHEET_EXPORT_TABS.map((tab) => tab.name))

  const returns = reread.worksheets[0]
  assert.equal(returns.getRow(2).getCell(3).value, 'R-1')
  assert.equal(returns.getRow(3).getCell(3).value, 'R-00351234567890')
  assert.equal(returns.getRow(3).getCell(2).numFmt, 'dd/mm/yy')
  assert.equal(returns.getRow(3).getCell(2).value.toISOString().slice(0, 10), '2026-12-11')
  assert.equal(returns.getRow(3).getCell(8).value, 'Ελέγχθηκε [2 φωτογραφίες]')
  assert.equal(returns.getRow(3).getCell(1).fill.fgColor.argb, 'FFFFB3B3')
  assert.equal(parseSheetWorksheet(returns)[1].sheet_row_color, 'red')
  assert.equal(parseSheetWorksheet(returns)[0].sheet_row_color, 'yellow')
  assert.equal(parseSheetWorksheet(reread.worksheets[1])[0].sheet_row_color, 'dark-green')

  const completed = reread.worksheets[2]
  assert.equal(completed.getRow(2).getCell(1).value, 'Επιστροφές')
  assert.equal(completed.getRow(3).getCell(3).value, 'R-4')
  assert.equal(completed.getRow(3).getCell(1).value, 1)
  assert.equal(completed.getRow(4).getCell(1).value, 'Service / Εγγυήσεις')
  assert.equal(completed.getRow(5).getCell(3).value, 'R-5')
  assert.equal(completed.getRow(5).getCell(1).value, 1)
  assert.equal(completed.getRow(5).getCell(9).value, 'ΜΠΑΛΑΡΗΣ')
  assert.equal(completed.getRow(5).getCell(10).value, 'Ναι')
  assert.equal(parseSheetWorksheet(completed).length, 2)
})

test('refuses a partial export when a sheet belongs to someone else or is not visible', () => {
  assert.throws(() => getSheetExportLists(lists.slice(0, 2), owner), /και στις τρεις/)
  assert.throws(() => getSheetExportLists(lists, 'other-owner'), /και στις τρεις/)
})
