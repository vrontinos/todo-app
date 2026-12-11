export function formatSheetDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''))
  return match ? `${match[3]}/${match[2]}/${match[1].slice(-2)}` : ''
}

export function parseSheetDateInput(value) {
  const text = String(value || '').trim()
  if (!text) return null

  let iso = text
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(text)
    if (!match) throw new Error('Γράψε ημερομηνία στη μορφή ηη/μμ/εε, π.χ. 02/02/26.')
    const [, day, month, rawYear] = match
    const year = rawYear.length === 2 ? `20${rawYear}` : rawYear
    iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  }

  const date = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) {
    throw new Error('Η ημερομηνία δεν είναι έγκυρη. Γράψε π.χ. 02/02/26.')
  }
  return iso
}
