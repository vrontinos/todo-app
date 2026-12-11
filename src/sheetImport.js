export const SHEET_FIELDS = [
  ['sheet_date', 'Ημερομηνία'],
  ['sheet_customer_code', 'Κωδικός πελάτη'],
  ['sheet_customer_name', 'Ονοματεπώνυμο'],
  ['sheet_contact', 'Ποιος μίλησε'],
  ['sheet_completed_by', 'Ποιος ολοκλήρωσε'],
  ['sheet_reason', 'Αιτιολογία επιστροφής'],
  ['sheet_action', 'Ενέργεια'],
]

const HEADER_ALIASES = {
  sheet_date: ['ημερομηνια καταχωρισης', 'ημερομηνια καταχωρησης', 'ημερομηνια'],
  sheet_customer_code: ['κωδικος πελατη', 'κωδικος', 'αριθμος παραγγελιας'],
  sheet_customer_name: ['ονοματεπωνυμο', 'πελατης', 'ονομα πελατη'],
  sheet_contact: ['ποιος μιλησε', 'υπευθυνος', 'εκπροσωπος'],
  sheet_completed_by: ['ποιος ολοκληρωσε', 'ολοκληρωσε', 'υπευθυνος ολοκληρωσης'],
  sheet_reason: ['αιτιολογια επιστροφης', 'αιτιολογια', 'περιγραφη'],
  sheet_action: ['ενεργεια', 'επιστροφη', 'ενεργεια επιστροφης'],
  sheet_observations: ['παρατηρησεις', 'σχολια'],
}

function normalizedHeader(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9α-ω]+/g, ' ').trim()
}

function cellText(cell) {
  const value = cell?.value
  if (value == null) return ''
  if (typeof value === 'object') {
    if (value.richText) return value.richText.map((part) => part.text || '').join('').trim()
    if (value.text != null) return String(value.text).trim()
    if (value.result != null) return String(value.result).trim()
    if (value instanceof Date) return value.toISOString().slice(0, 10)
  }
  return String(value).trim()
}

function cellDate(cell) {
  const value = cell?.value
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10)
  }
  if (typeof value === 'number') {
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(value * 86400000))
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
  }
  const text = cellText(cell)
  if (!text) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const parts = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
  if (!parts) throw new Error(`Μη αναγνωρίσιμη ημερομηνία: ${text}`)
  const [, day, month, year] = parts
  const result = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  if (new Date(`${result}T00:00:00Z`).toISOString().slice(0, 10) !== result) {
    throw new Error(`Μη έγκυρη ημερομηνία: ${text}`)
  }
  return result
}

function rowColor(row) {
  const rgb = row.getCell(1).fill?.fgColor?.argb?.toUpperCase()
  if (rgb === 'FFFFFF00' || rgb === 'FFFF00') return 'yellow'
  if (rgb === 'FF92D050' || rgb === 'FF00B050') return 'green'
  if (row.getCell(1).fill?.fgColor?.theme === 9) return 'dark-green'
  return 'none'
}

export function buildSheetTitle(row) {
  return [row.sheet_customer_code, row.sheet_customer_name].filter(Boolean).join(' · ') ||
    row.sheet_reason?.slice(0, 100) || 'Νέα γραμμή'
}

export function getSheetRowKey(row) {
  return SHEET_FIELDS.filter(([field]) => field !== 'sheet_completed_by')
    .map(([field]) => String(row[field] || '').trim().toLocaleLowerCase('el'))
    .join('\u001f')
}

export function parseSheetWorksheet(worksheet) {
  let headerRow = null
  let columns = null
  for (let rowNumber = 1; rowNumber <= Math.min(worksheet.rowCount, 20); rowNumber += 1) {
    const row = worksheet.getRow(rowNumber)
    const found = {}
    for (let column = 1; column <= Math.min(row.cellCount, 30); column += 1) {
      const header = normalizedHeader(cellText(row.getCell(column)))
      for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
        if (aliases.includes(header)) found[field] = column
      }
    }
    if (['sheet_date', 'sheet_customer_code', 'sheet_customer_name', 'sheet_reason', 'sheet_action']
      .every((field) => found[field])) {
      headerRow = rowNumber
      columns = found
      break
    }
  }
  if (!headerRow) throw new Error(`Στο φύλλο «${worksheet.name}» λείπουν οι απαιτούμενες επικεφαλίδες.`)

  const rows = []
  for (let rowNumber = headerRow + 1; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const excelRow = worksheet.getRow(rowNumber)
    if (columns.sheet_observations && cellText(excelRow.getCell(columns.sheet_observations))) {
      throw new Error(`Στο φύλλο «${worksheet.name}» υπάρχουν Παρατηρήσεις στη γραμμή ${rowNumber}. Μετέφερέ τες στις σημειώσεις πριν την εισαγωγή.`)
    }
    const row = Object.fromEntries(SHEET_FIELDS.map(([field]) => [field, null]))
    for (const [field, column] of Object.entries(columns)) {
      if (field === 'sheet_observations') continue
      row[field] = field === 'sheet_date'
        ? cellDate(excelRow.getCell(column))
        : cellText(excelRow.getCell(column)) || null
    }
    if (SHEET_FIELDS.every(([field]) => !row[field])) continue
    row.sheet_row_color = rowColor(excelRow)
    rows.push(row)
    if (rows.length > 5000) throw new Error('Το όριο είναι 5.000 γραμμές ανά φύλλο.')
  }
  return rows
}

export async function readSheetWorkbook(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error('Το αρχείο Excel πρέπει να είναι έως 10 MB.')
  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await file.arrayBuffer())
  return workbook.worksheets.map((sheet) => ({
    name: sheet.name,
    rows: parseSheetWorksheet(sheet),
  }))
}
