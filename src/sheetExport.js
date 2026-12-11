import { SHEET_FIELDS } from './sheetImport.js'
import { groupCompletedSheetTasks } from './sheetCompletion.js'
import { sortSheetTasks } from './sheetSort.js'
import { getNoteImagePaths } from './noteImageRules.js'

export const SHEET_EXPORT_TABS = [
  { role: 'returns', name: 'ΕΠΙΣΤΡΟΦΕΣ' },
  { role: 'service', name: 'ΕΠΙΣΤΡΟΦΕΣ-SERVICE-ΕΓΓΥΗΣΕΙΣ' },
  { role: 'completed', name: 'ΕΠΙΣΤΡΟΦΕΣ ΟΛΟΚΛΗΡΩΜΕΝΑ' },
]

const ROW_FILLS = {
  yellow: 'FFFFF3AC',
  green: 'FF92D050',
  'dark-green': 'FF70AD47',
  red: 'FFFFB3B3',
}

export function getSheetExportLists(lists, ownerId) {
  if (!ownerId) throw new Error('Δεν βρέθηκε ο ιδιοκτήτης των λιστών.')
  return SHEET_EXPORT_TABS.map(({ role }) => {
    const list = lists.find((item) => item.owner_user_id === ownerId
      && item.view_mode === 'sheet' && item.sheet_role === role)
    if (!list) throw new Error('Χρειάζεται πρόσβαση και στις τρεις λίστες για την εξαγωγή.')
    return list
  })
}

function noteText(note) {
  const content = String(note.content || '').trim()
  const imageCount = getNoteImagePaths(note).length
  const pictures = imageCount ? `[${imageCount} φωτογραφίες]` : ''
  return [content, pictures].filter(Boolean).join(' ')
}

function addTaskRow(sheet, task, number, notesByTask) {
  const sheetDate = /^\d{4}-\d{2}-\d{2}$/.test(task.sheet_date || '')
    ? new Date(`${task.sheet_date}T00:00:00Z`) : null
  const notes = (notesByTask.get(String(task.id)) || []).map(noteText).filter(Boolean).join('\n')
  const row = sheet.addRow({
    number,
    sheet_date: sheetDate,
    ...Object.fromEntries(SHEET_FIELDS.filter(([field]) => field !== 'sheet_date')
      .map(([field]) => [field, task[field] || ''])),
    notes,
    sheet_completed_by: task.sheet_completed_by || '',
    completed: task.completed ? 'Ναι' : 'Όχι',
  })
  row.getCell('sheet_date').numFmt = 'dd/mm/yy'
  row.getCell('sheet_customer_code').numFmt = '@'
  row.alignment = { vertical: 'middle', wrapText: true }
  row.height = notes ? 34 : 24
  const fill = ROW_FILLS[task.sheet_row_color]
  if (fill) row.eachCell({ includeEmpty: true }, (cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }
    cell.font = { color: { argb: task.sheet_row_color === 'dark-green' ? 'FF7A1212' : 'FF242424' } }
  })
}

export async function buildSheetExportWorkbook(lists, tasks, notes = []) {
  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  const ownerId = lists[0]?.owner_user_id
  const notesByTask = new Map()
  for (const note of notes) {
    const key = String(note.task_id)
    if (!notesByTask.has(key)) notesByTask.set(key, [])
    notesByTask.get(key).push(note)
  }

  for (const [index, tab] of SHEET_EXPORT_TABS.entries()) {
    const list = lists[index]
    if (list?.sheet_role !== tab.role || list.owner_user_id !== ownerId) {
      throw new Error('Οι λίστες εξαγωγής δεν αντιστοιχούν στην ίδια ομάδα.')
    }
    const sheet = workbook.addWorksheet(tab.name, { views: [{ state: 'frozen', ySplit: 1 }] })
    sheet.columns = [
      { header: '#', key: 'number', width: 7 },
      ...SHEET_FIELDS.map(([field, header]) => ({ header, key: field,
        width: field === 'sheet_date' ? 13 : field === 'sheet_customer_code' ? 22
          : ['sheet_reason', 'sheet_action'].includes(field) ? 48 : 25 })),
      { header: 'Σημειώσεις', key: 'notes', width: 48 },
      { header: 'Ποιος παρέλαβε', key: 'sheet_completed_by', width: 22 },
      { header: 'Ολοκληρώθηκε', key: 'completed', width: 18 },
    ]
    sheet.getRow(1).height = 26
    sheet.getRow(1).eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
      cell.alignment = { vertical: 'middle' }
    })
    sheet.autoFilter = { from: 'A1', to: 'J1' }

    const rows = sortSheetTasks(tasks.filter((task) => String(task.list_id) === String(list.id)))
    if (tab.role !== 'completed') {
      rows.forEach((task, rowIndex) => addTaskRow(sheet, task, rowIndex + 1, notesByTask))
      continue
    }
    for (const group of groupCompletedSheetTasks(rows, lists, ownerId)) {
      const heading = sheet.addRow([group.title])
      heading.height = 25
      heading.getCell(1).font = { bold: true, color: { argb: 'FF1E293B' } }
      for (let column = 1; column <= 10; column += 1) {
        heading.getCell(column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }
      }
      group.tasks.forEach((task, rowIndex) => addTaskRow(sheet, task, rowIndex + 1, notesByTask))
    }
  }
  return workbook
}
