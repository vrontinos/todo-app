import { useEffect, useMemo, useRef, useState } from 'react'
import { SHEET_FIELDS, getSheetRowKey, readSheetWorkbook } from './sheetImport'
import { SHEET_SORT_OPTIONS, sortSheetTasks } from './sheetSort'
import './SheetTaskTable.css'

function SheetCell({ task, field, label, onSave, disabled }) {
  const value = task[field] || ''
  const [draft, setDraft] = useState(value)
  const cancelled = useRef(false)

  function commit() {
    if (cancelled.current) { cancelled.current = false; return }
    const next = field === 'sheet_date' ? draft || null : draft.trim() || null
    if (next !== (value || null)) onSave(task, field, next)
  }

  const isLong = ['sheet_reason', 'sheet_action', 'sheet_observations'].includes(field)
  const common = {
    value: draft,
    disabled,
    'aria-label': label,
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === 'Escape') {
        cancelled.current = true
        setDraft(value)
        event.currentTarget.blur()
      } else if (event.key === 'Enter' && (!isLong || event.ctrlKey)) {
        event.preventDefault()
        event.currentTarget.blur()
      }
    },
  }
  return isLong
    ? <textarea {...common} rows={Math.min(5, Math.max(2, Math.ceil(draft.length / 45)))} />
    : <input {...common} type={field === 'sheet_date' ? 'date' : 'text'} />
}

function ContactCell({ task, contacts, onSave, onCreate, onRefresh, disabled, label }) {
  const value = task.sheet_contact || ''
  const hasSavedOption = contacts.includes(value)

  async function change(event) {
    if (event.target.value !== '__new__') {
      onSave(task, 'sheet_contact', event.target.value || null)
      return
    }
    const entered = window.prompt('Όνομα νέου υπευθύνου:')
    if (entered === null) return
    try {
      const name = await onCreate(entered)
      if (name) onSave(task, 'sheet_contact', name)
    } catch (error) {
      window.alert(error.message || 'Το όνομα δεν αποθηκεύτηκε.')
    }
  }

  return <select value={value} onChange={change} onFocus={onRefresh} disabled={disabled} aria-label={label}>
    <option value="">Επίλεξε όνομα</option>
    {value && !hasSavedOption && <option value={value}>{value}</option>}
    {contacts.map((name) => <option value={name} key={name}>{name}</option>)}
    <option value="__new__">+ Νέο όνομα…</option>
  </select>
}

function savedSortMode(listId) {
  try {
    const value = localStorage.getItem(`sheet-sort:${listId}`)
    return SHEET_SORT_OPTIONS.some(([mode]) => mode === value) ? value : 'position'
  } catch { return 'position' }
}

export default function SheetTaskTable({ tasks, listId, listName, contacts, activeTaskId, isOffline, onAdd, onSave, onOpen, onDelete, onToggle, onImport, onCreateContact, onRefreshContacts }) {
  const [workbookSheets, setWorkbookSheets] = useState(null)
  const [sheetIndex, setSheetIndex] = useState(0)
  const [importError, setImportError] = useState('')
  const [importing, setImporting] = useState(false)
  const [sortMode, setSortMode] = useState(() => savedSortMode(listId))
  const [newRowId, setNewRowId] = useState(null)
  const rootRef = useRef(null)
  const fileInput = useRef(null)
  const ordered = useMemo(() => sortSheetTasks(tasks, sortMode), [tasks, sortMode])
  const importedRows = useMemo(() => workbookSheets?.[sheetIndex]?.rows || [], [workbookSheets, sheetIndex])
  const existingKeys = useMemo(() => new Set(tasks.map(getSheetRowKey)), [tasks])
  const newRows = useMemo(() => {
    const seen = new Set(existingKeys)
    return importedRows.filter((row) => {
      const key = getSheetRowKey(row)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [importedRows, existingKeys])

  useEffect(() => {
    if (newRowId == null || !ordered.some((task) => task.id === newRowId)) return
    const frame = requestAnimationFrame(() => {
      const scrollArea = rootRef.current?.closest('.main-scroll-area')
      scrollArea?.scrollTo({ top: scrollArea.scrollHeight, behavior: 'smooth' })
      setNewRowId(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [newRowId, ordered])

  async function addRow() {
    const id = await onAdd()
    if (id != null) setNewRowId(id)
  }

  function changeSort(event) {
    const next = event.target.value
    setSortMode(next)
    try { localStorage.setItem(`sheet-sort:${listId}`, next) } catch { /* local preference unavailable */ }
  }

  async function pickExcel(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setImportError('')
    try {
      const sheets = await readSheetWorkbook(file)
      if (!sheets.length) throw new Error('Δεν βρέθηκε φύλλο Excel.')
      setWorkbookSheets(sheets)
      const target = listName.includes('SERVICE')
        ? sheets.findIndex((sheet) => /service/i.test(sheet.name))
        : sheets.findIndex((sheet) => /επιστροφ/i.test(sheet.name.toLocaleLowerCase('el')))
      setSheetIndex(Math.max(0, target))
    } catch (error) {
      setWorkbookSheets(null)
      setImportError(error.message || 'Το αρχείο Excel δεν διαβάστηκε.')
    }
  }

  async function confirmImport() {
    if (!newRows.length || importing || isOffline) return
    setImporting(true)
    setImportError('')
    try {
      await onImport(newRows)
      setWorkbookSheets(null)
    } catch (error) {
      setImportError(error.message || 'Η εισαγωγή απέτυχε.')
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="sheet-view" ref={rootRef}>
      <div className="sheet-toolbar">
        <label className="sheet-sort-control">Ταξινόμηση <select value={sortMode} onChange={changeSort} aria-label="Ταξινόμηση πίνακα">
          {SHEET_SORT_OPTIONS.map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
        </select></label>
        <span className="sheet-row-count">Γραμμές: {ordered.length}</span>
        <div className="sheet-toolbar-buttons">
          <input ref={fileInput} type="file" accept=".xlsx" onChange={pickExcel} hidden aria-label="Αρχείο Excel" />
          <button type="button" onClick={() => fileInput.current?.click()} disabled={isOffline || importing}>Εισαγωγή Excel</button>
          <button type="button" className="sheet-primary" onClick={addRow} disabled={isOffline || importing}>+ Νέα γραμμή</button>
        </div>
      </div>
      {importError && <p className="sheet-error" role="alert">{importError}</p>}
      {workbookSheets && (
        <div className="sheet-import-preview" role="region" aria-label="Προεπισκόπηση εισαγωγής Excel">
          <label>Φύλλο <select value={sheetIndex} onChange={(event) => setSheetIndex(Number(event.target.value))}>
            {workbookSheets.map((sheet, index) => <option key={index} value={index}>{sheet.name} ({sheet.rows.length})</option>)}
          </select></label>
          <span>{newRows.length} νέες γραμμές · {importedRows.length - newRows.length} ίδιες παραλείπονται</span>
          <div className="sheet-preview-samples">
            {newRows.slice(0, 3).map((row, index) => <div key={index}>{row.sheet_date || '—'} · {row.sheet_customer_code || '—'} · {row.sheet_customer_name || '—'}</div>)}
          </div>
          <div className="sheet-toolbar-buttons">
            <button type="button" onClick={() => setWorkbookSheets(null)} disabled={importing}>Άκυρο</button>
            <button type="button" className="sheet-primary" onClick={confirmImport} disabled={!newRows.length || importing || isOffline}>
              {importing ? 'Εισαγωγή...' : `Προσθήκη ${newRows.length} γραμμών`}
            </button>
          </div>
        </div>
      )}
      <div className="sheet-table-scroll">
        <table className="sheet-table">
          <thead><tr><th scope="col">#</th>{SHEET_FIELDS.map(([field, label]) => <th scope="col" key={field}>{label}</th>)}<th scope="col">Σημειώσεις / Ενέργειες</th></tr></thead>
          <tbody>
            {ordered.map((task, index) => <tr key={task.id} data-sheet-row-id={task.id} className={`sheet-row sheet-color-${task.sheet_row_color || 'none'} ${task.completed ? 'sheet-completed' : ''} ${activeTaskId === task.id ? 'sheet-active' : ''}`}>
              <th scope="row" className="sheet-number">{index + 1}</th>
              {SHEET_FIELDS.map(([field, label]) => <td data-label={label} key={field} className={`sheet-cell-${field}`}>
                {field === 'sheet_contact'
                  ? <ContactCell task={task} contacts={contacts} onSave={onSave} onCreate={onCreateContact} onRefresh={onRefreshContacts} disabled={isOffline} label={`${label}, γραμμή ${index + 1}`} />
                  : <SheetCell key={`${field}:${task[field] || ''}`} task={task} field={field} label={`${label}, γραμμή ${index + 1}`} onSave={onSave} disabled={isOffline} />}
              </td>)}
              <td data-label="Σημειώσεις / Ενέργειες" className="sheet-actions">
                <button type="button" onClick={() => onOpen(task)} title="Σημειώσεις και φωτογραφίες">Σημειώσεις{task.notes_count ? ` (${task.notes_count})` : ''}</button>
                <label className="sheet-complete"><input type="checkbox" checked={!!task.completed} onChange={() => onToggle(task)} disabled={isOffline} /> Ολοκληρώθηκε</label>
                <label className="sheet-color-choice">Χρώμα <select value={task.sheet_row_color || 'none'} onChange={(event) => onSave(task, 'sheet_row_color', event.target.value)} disabled={isOffline}>
                  <option value="none">Χωρίς</option><option value="yellow">Κίτρινο</option><option value="green">Πράσινο</option><option value="dark-green">Σκούρο πράσινο</option>
                </select></label>
                <button type="button" className="sheet-delete" onClick={() => onDelete(task.id)} disabled={isOffline} title="Διαγραφή γραμμής">Διαγραφή</button>
              </td>
            </tr>)}
          </tbody>
        </table>
        {!ordered.length && <p className="sheet-empty">Δεν υπάρχουν γραμμές. Πάτησε «Νέα γραμμή» ή «Εισαγωγή Excel».</p>}
      </div>
    </div>
  )
}
