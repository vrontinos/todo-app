import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { buildSheetTitle, getSheetRowKey, parseSheetWorksheet } from '../src/sheetImport.js'

test('imports the two Excel header layouts, skipping separator rows and preserving text and highlights', () => {
  const workbook = new ExcelJS.Workbook()
  const returns = workbook.addWorksheet('Επιστροφές')
  returns.addRow(['Ημερομηνία Καταχώρισης', 'Κωδικός Πελάτη', 'Ονοματεπώνυμο', 'Ποιος Μίλησε', 'Αιτιολογία Επιστροφής', 'Ενέργεια', 'Παρατηρήσεις'])
  returns.addRow([new Date('2026-12-03T00:00:00Z'), 'R-123', 'Μαρία', 'Ειρήνη', 'Λεπτομερής λόγος', 'Επιστροφή', ''])
  returns.addRow([])
  returns.addRow(['04/12/26', 'R-124', 'Νίκος', 'Άννα', 'Άλλος λόγος', '', ''])
  returns.getRow(4).getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } }
  const parsed = parseSheetWorksheet(returns)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], {
    sheet_date: '2026-12-03', sheet_customer_code: 'R-123', sheet_customer_name: 'Μαρία',
    sheet_contact: 'Ειρήνη', sheet_completed_by: null, sheet_reason: 'Λεπτομερής λόγος', sheet_action: 'Επιστροφή',
    sheet_row_color: 'none',
  })
  assert.equal(parsed[1].sheet_row_color, 'green')
  assert.equal(parsed[1].sheet_date, '2026-12-04')
  assert.equal(buildSheetTitle(parsed[0]), 'R-123 · Μαρία')
  assert.equal(getSheetRowKey(parsed[0]), getSheetRowKey({ ...parsed[0], sheet_row_color: 'yellow' }))
  assert.equal(getSheetRowKey(parsed[0]), getSheetRowKey({ ...parsed[0], sheet_completed_by: 'ΚΩΣΤΑΣ' }))

  const service = workbook.addWorksheet('Service')
  service.addRow(['Ημερομηνία Καταχώρισης', 'Κωδικός Πελάτη', 'Ονοματεπώνυμο', 'Ποιος Μίλησε', 'Αιτιολογία Επιστροφής', 'Ενέργεια'])
  assert.deepEqual(parseSheetWorksheet(service), [])
  const withReceiver = workbook.addWorksheet('Με παραλήπτη')
  withReceiver.addRow(['Ημερομηνία', 'Κωδικός Πελάτη', 'Ονοματεπώνυμο', 'Ποιος Μίλησε', 'Αιτιολογία', 'Ενέργεια', 'Ποιος Παρέλαβε'])
  withReceiver.addRow(['05/12/26', 'R-125', 'Δοκιμή', 'ΕΙΡΗΝΗ', 'Επιστροφή', 'Παραλαβή', 'ΧΑΡΙΝΟΣ'])
  assert.equal(parseSheetWorksheet(withReceiver)[0].sheet_completed_by, 'ΧΑΡΙΝΟΣ')
  returns.getRow(2).getCell(7).value = 'Κρυφό περιεχόμενο'
  assert.throws(() => parseSheetWorksheet(returns), /Μετέφερέ τες στις σημειώσεις/)
})

test('does not silently import an unrelated spreadsheet', () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Άλλο')
  sheet.addRow(['Προϊόν', 'Τιμή'])
  assert.throws(() => parseSheetWorksheet(sheet), /επικεφαλίδες/)
})
