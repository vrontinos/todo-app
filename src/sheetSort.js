export function sortSheetTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const first = Date.parse(a.created_at || '') || 0
    const second = Date.parse(b.created_at || '') || 0
    return first - second || Number(a.id) - Number(b.id)
  })
}

export function normalizeSheetContactName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleUpperCase('el')
}

export function groupSheetStaff(rows) {
  return {
    contact: rows.filter((row) => row.staff_role === 'contact').map((row) => row.name),
    completion: rows.filter((row) => row.staff_role === 'completion').map((row) => row.name),
  }
}
