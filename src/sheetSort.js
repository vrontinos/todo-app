export const SHEET_SORT_OPTIONS = [
  ['position', 'Σειρά γραμμών'],
  ['date-asc', 'Ημερομηνία ↑'],
  ['date-desc', 'Ημερομηνία ↓'],
  ['name-asc', 'Ονοματεπώνυμο Α–Ω'],
  ['name-desc', 'Ονοματεπώνυμο Ω–Α'],
]

export function sortSheetTasks(tasks, mode = 'position') {
  const [field, direction] = mode.split('-')
  return [...tasks].sort((a, b) => {
    if (field === 'date' || field === 'name') {
      const key = field === 'date' ? 'sheet_date' : 'sheet_customer_name'
      const left = String(a[key] || '').trim()
      const right = String(b[key] || '').trim()
      if (!left && right) return 1
      if (left && !right) return -1
      if (left && right) {
        const comparison = field === 'date'
          ? left.localeCompare(right)
          : left.localeCompare(right, 'el', { sensitivity: 'base', numeric: true })
        if (comparison) return direction === 'desc' ? -comparison : comparison
      }
    }
    return (Number(a.position) || 0) - (Number(b.position) || 0) || Number(a.id) - Number(b.id)
  })
}

export function normalizeSheetContactName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleUpperCase('el')
}
