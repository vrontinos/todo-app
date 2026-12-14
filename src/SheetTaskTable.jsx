import { useEffect, useMemo, useRef, useState } from 'react'
import { SHEET_FIELDS, getSheetRowKey, readSheetWorkbook } from './sheetImport'
import { sortSheetTasks } from './sheetSort'
import { groupCompletedSheetTasks } from './sheetCompletion'
import { formatSheetDate, parseSheetDateInput } from './sheetDate'
import './SheetTaskTable.css'

function SheetDateCell({ task, label, onSave, disabled }) {
  const value = task.sheet_date || null
  const [draft, setDraft] = useState(formatSheetDate(value))
  const cancelled = useRef(false)

  function commit() {
    if (cancelled.current) { cancelled.current = false; return }
    try {
      const next = parseSheetDateInput(draft)
      setDraft(formatSheetDate(next))
      if (next !== value) onSave(task, 'sheet_date', next)
    } catch (error) {
      window.alert(error.message)
      setDraft(formatSheetDate(value))
    }
  }

  return <input type="text" inputMode="text" value={draft} placeholder="ηη/μμ/εε"
    disabled={disabled} aria-label={label} onChange={(event) => setDraft(event.target.value)}
    onBlur={commit} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        cancelled.current = true
        setDraft(formatSheetDate(value))
        event.currentTarget.blur()
      } else if (event.key === 'Enter') {
        event.currentTarget.blur()
      }
    }} />
}

function SheetCell({ task, field, label, onSave, disabled }) {
  const value = task[field] || ''
  const [draft, setDraft] = useState(value)
  const cancelled = useRef(false)

  function commit() {
    if (cancelled.current) { cancelled.current = false; return }
    const next = draft.trim() || null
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
        event.stopPropagation()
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
    : <input {...common} type="text" />
}

function ContactCell({ task, field, contacts, onSave, onCreate, onRefresh, onConfirm, disabled, label, role = 'contact', placeholder = 'Επίλεξε όνομα' }) {
  const value = task[field] || ''
  const hasSavedOption = contacts.includes(value)
  const [confirming, setConfirming] = useState(false)
  const currentValue = useRef(value)
  currentValue.current = value

  async function change(event) {
    const select = event.currentTarget
    const selected = select.value
    select.value = value
    if (confirming) return
    let next = selected
    if (selected === '__new__') {
      const entered = window.prompt(role === 'completion' ? 'Όνομα νέου παραλήπτη:' : 'Όνομα νέου υπευθύνου:')
      if (entered === null || !entered.trim()) return
      next = entered.trim()
    }
    if (next === value) return
    setConfirming(true)
    try {
      const fieldName = role === 'completion' ? 'Ποιος παρέλαβε' : 'Ποιος μίλησε'
      const confirmed = await onConfirm(`Να αλλάξει το «${fieldName}» από «${value || 'χωρίς όνομα'}» σε «${next || 'χωρίς όνομα'}»;`)
      if (!confirmed) return
      if (currentValue.current !== value) {
        window.alert('Το όνομα άλλαξε από άλλον χρήστη. Δοκίμασε ξανά με την τρέχουσα τιμή.')
        return
      }
      if (selected === '__new__') {
        const name = await onCreate(next, role)
        if (name) await onSave(task, field, name)
      } else {
        await onSave(task, field, next || null)
      }
    } catch (error) {
      window.alert(error.message || 'Το όνομα δεν αποθηκεύτηκε.')
    } finally {
      select.value = currentValue.current
      setConfirming(false)
    }
  }

  return <select value={value} onChange={change} onFocus={onRefresh} disabled={disabled || confirming} aria-label={label} title={label}>
    <option value="" disabled={task.completed}>{placeholder}</option>
    {value && !hasSavedOption && <option value={value}>{value}</option>}
    {contacts.map((name) => <option value={name} key={name}>{name}</option>)}
    <option value="__new__">+ Νέο όνομα…</option>
  </select>
}

export default function SheetTaskTable({ tasks, listName, completedSources, ownerId, contacts, completionContacts, activeTaskId, isOffline, onAdd, onSave, onOpen, onDelete, onToggle, onImport, onExport, onOpenTrash, onCreateContact, onRefreshContacts, onConfirmNameChange }) {
  const [workbookSheets, setWorkbookSheets] = useState(null)
  const [sheetIndex, setSheetIndex] = useState(0)
  const [importError, setImportError] = useState('')
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [newRowId, setNewRowId] = useState(null)
  const [newRowOpen, setNewRowOpen] = useState(false)
  const [newContact, setNewContact] = useState('')
  const [creatingRow, setCreatingRow] = useState(false)
  const [newRowError, setNewRowError] = useState('')
  const rootRef = useRef(null)
  const toolbarRef = useRef(null)
  const fileInput = useRef(null)
  const ordered = useMemo(() => sortSheetTasks(tasks), [tasks])
  const completedView = Array.isArray(completedSources)
  const groups = completedView
    ? groupCompletedSheetTasks(ordered, completedSources, ownerId)
    : [{ key: 'all', title: null, tasks: ordered }]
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
  const missingImportContacts = newRows.filter((row) => !String(row.sheet_contact || '').trim()).length

  useEffect(() => {
    const toolbar = toolbarRef.current
    const root = rootRef.current
    if (!toolbar || !root) return
    const updateHeight = () => root.style.setProperty('--sheet-toolbar-height', `${toolbar.getBoundingClientRect().height}px`)
    updateHeight()
    const observer = new ResizeObserver(updateHeight)
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [])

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
    if (!newContact || creatingRow || isOffline) return
    setCreatingRow(true)
    setNewRowError('')
    try {
      const id = await onAdd(newContact)
      if (id != null) {
        setNewRowId(id)
        setNewRowOpen(false)
        setNewContact('')
      }
    } catch (error) {
      setNewRowError(error.message || 'Η γραμμή δεν προστέθηκε.')
    } finally {
      setCreatingRow(false)
    }
  }

  async function pickNewContact(event) {
    const value = event.target.value
    setNewRowError('')
    if (value !== '__new__') { setNewContact(value); return }
    const entered = window.prompt('Όνομα νέου υπευθύνου:')
    if (entered === null) { setNewContact(''); return }
    try {
      setNewContact(await onCreateContact(entered))
    } catch (error) {
      setNewContact('')
      setNewRowError(error.message || 'Το όνομα δεν αποθηκεύτηκε.')
    }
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

  async function exportExcel() {
    if (exporting || isOffline) return
    setExporting(true)
    setExportError('')
    try {
      await onExport()
    } catch (error) {
      setExportError(error.message || 'Το Excel δεν δημιουργήθηκε. Δοκίμασε ξανά.')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="sheet-view" ref={rootRef}>
      <div className="sheet-toolbar" ref={toolbarRef}>
        <span className="sheet-row-count">Γραμμές: {ordered.length}</span>
        <div className="sheet-toolbar-buttons">
          <button type="button" onClick={exportExcel} disabled={isOffline || exporting}>
            {exporting ? 'Ετοιμασία Excel…' : 'Εξαγωγή Excel'}
          </button>
          {onOpenTrash && <button type="button" onClick={onOpenTrash} aria-label={`Κάδος λίστας ${listName}`}>Κάδος</button>}
          {!completedView && <>
            <input ref={fileInput} type="file" accept=".xlsx" onChange={pickExcel} hidden aria-label="Αρχείο Excel" />
            <button type="button" onClick={() => fileInput.current?.click()} disabled={isOffline || importing}>Εισαγωγή Excel</button>
            <button type="button" className="sheet-primary" onClick={() => { setNewRowOpen(true); setNewRowError('') }} disabled={isOffline || importing || creatingRow}>+ Νέα γραμμή</button>
          </>}
        </div>
        {newRowOpen && <div className="sheet-new-row-form" role="group" aria-label="Καταχώριση νέας γραμμής">
          <label>Ποιος μίλησε * <select value={newContact} onChange={pickNewContact} onFocus={onRefreshContacts} disabled={isOffline || creatingRow} aria-label="Ποιος μίλησε για τη νέα γραμμή">
            <option value="">Επίλεξε όνομα</option>
            {contacts.map((name) => <option value={name} key={name}>{name}</option>)}
            <option value="__new__">+ Νέο όνομα…</option>
          </select></label>
          <button type="button" onClick={() => { setNewRowOpen(false); setNewContact(''); setNewRowError('') }} disabled={creatingRow}>Άκυρο</button>
          <button type="button" className="sheet-primary" onClick={addRow} disabled={!newContact || isOffline || creatingRow}>{creatingRow ? 'Καταχώριση...' : 'Καταχώριση γραμμής'}</button>
          {newRowError && <span className="sheet-error" role="alert">{newRowError}</span>}
        </div>}
      </div>
      {importError && <p className="sheet-error" role="alert">{importError}</p>}
      {exportError && <p className="sheet-error" role="alert">{exportError}</p>}
      {workbookSheets && (
        <div className="sheet-import-preview" role="region" aria-label="Προεπισκόπηση εισαγωγής Excel">
          <label>Φύλλο <select value={sheetIndex} onChange={(event) => setSheetIndex(Number(event.target.value))}>
            {workbookSheets.map((sheet, index) => <option key={index} value={index}>{sheet.name} ({sheet.rows.length})</option>)}
          </select></label>
          <span>{newRows.length} νέες γραμμές · {importedRows.length - newRows.length} ίδιες παραλείπονται</span>
          {missingImportContacts > 0 && <span className="sheet-error" role="alert">{missingImportContacts} γραμμές χωρίς «Ποιος μίλησε». Συμπλήρωσέ τες στο Excel πριν την εισαγωγή.</span>}
          <div className="sheet-preview-samples">
            {newRows.slice(0, 3).map((row, index) => <div key={index}>{formatSheetDate(row.sheet_date) || '—'} · {row.sheet_customer_code || '—'} · {row.sheet_customer_name || '—'}</div>)}
          </div>
          <div className="sheet-toolbar-buttons">
            <button type="button" onClick={() => setWorkbookSheets(null)} disabled={importing}>Άκυρο</button>
            <button type="button" className="sheet-primary" onClick={confirmImport} disabled={!newRows.length || missingImportContacts > 0 || importing || isOffline}>
              {importing ? 'Εισαγωγή...' : `Προσθήκη ${newRows.length} γραμμών`}
            </button>
          </div>
        </div>
      )}
      <div className="sheet-table-scroll">
        {groups.map((group) => <section className="sheet-group" key={group.key} aria-label={group.title || 'Γραμμές'}>
        {group.title && <h3 className="sheet-group-title">{group.title} <span>{group.tasks.length}</span></h3>}
        <table className="sheet-table">
          <thead><tr><th scope="col">#</th>{SHEET_FIELDS.map(([field, label]) => <th scope="col" key={field}>{label}</th>)}<th scope="col">Σημειώσεις / Ενέργειες</th><th scope="col">Ποιος παρέλαβε</th></tr></thead>
          <tbody>
            {group.tasks.map((task, index) => <tr key={task.id} data-sheet-row-id={task.id} className={`sheet-row sheet-color-${task.sheet_row_color || 'none'} ${task.notes_count > 0 ? 'sheet-has-notes' : ''} ${task.completed ? 'sheet-completed' : ''} ${activeTaskId === task.id ? 'sheet-active' : ''}`}>
              <th scope="row" className="sheet-number">{index + 1}</th>
              {SHEET_FIELDS.map(([field, label]) => <td data-label={label} key={field} className={`sheet-cell-${field}`}>
                {field === 'sheet_date'
                  ? <SheetDateCell key={task.sheet_date || ''} task={task} label={`Ημερομηνία, γραμμή ${index + 1}`} onSave={onSave} disabled={isOffline} />
                  : field === 'sheet_contact'
                  ? <ContactCell task={task} field={field} contacts={contacts} onSave={onSave} onCreate={onCreateContact} onRefresh={onRefreshContacts} onConfirm={onConfirmNameChange} disabled={isOffline} label={`${label}, γραμμή ${index + 1}`} />
                  : <SheetCell key={`${field}:${task[field] || ''}`} task={task} field={field} label={`${label}, γραμμή ${index + 1}`} onSave={onSave} disabled={isOffline} />}
              </td>)}
              <td data-label="Σημειώσεις / Ενέργειες" className="sheet-actions">
                <div className="sheet-action-bar">
                  <button type="button" className={`sheet-notes-button${task.notes_count > 0 ? ' has-notes' : ''}`} onClick={() => onOpen(task)} title="Σημειώσεις και φωτογραφίες" aria-label={`Σημειώσεις και φωτογραφίες, γραμμή ${index + 1}${task.notes_count ? `, ${task.notes_count} σημειώσεις` : ''}`}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 3.5h10l4 4V20a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M15 3.5V8h4M7.5 12h9M7.5 16h7"/></svg>
                    <span className="sheet-notes-label">Σημ.</span>
                    {task.notes_count > 0 && <span className="sheet-notes-count">{task.notes_count}</span>}
                  </button>
                  <label className="sheet-color-choice"><span>Χρώμα</span><select value={task.sheet_row_color || 'none'} onChange={(event) => onSave(task, 'sheet_row_color', event.target.value)} disabled={isOffline} aria-label={`Χρώμα, γραμμή ${index + 1}`} title="Χρώμα γραμμής">
                    <option value="none">Χωρίς</option><option value="yellow">Κίτρινο</option><option value="green">Πράσινο</option><option value="dark-green">Σκούρο</option><option value="red">Κόκκινο</option>
                  </select></label>
                  <button type="button" className="sheet-delete" onClick={() => onDelete(task.id)} disabled={isOffline} title="Διαγραφή γραμμής" aria-label={`Διαγραφή γραμμής ${index + 1}`}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6"/></svg>
                  </button>
                </div>
              </td>
              <td data-label="Ποιος παρέλαβε" className="sheet-finish-cell">
                <div className="sheet-finish-controls">
                  <ContactCell task={task} field="sheet_completed_by" contacts={completionContacts} onSave={onSave} onCreate={onCreateContact} onRefresh={onRefreshContacts} onConfirm={onConfirmNameChange} disabled={isOffline} label={`Ποιος παρέλαβε, γραμμή ${index + 1}`} role="completion" />
                  <label className="sheet-complete" title="Ολοκληρώθηκε"><input type="checkbox" checked={!!task.completed} onChange={() => onToggle(task)} disabled={isOffline} aria-label={`Ολοκληρώθηκε, γραμμή ${index + 1}`} /><span>Ολοκληρώθηκε</span></label>
                </div>
              </td>
            </tr>)}
          </tbody>
        </table>
        {!group.tasks.length && <p className="sheet-empty">{completedView ? 'Δεν υπάρχουν ολοκληρωμένες γραμμές.' : 'Δεν υπάρχουν γραμμές. Πάτησε «Νέα γραμμή» ή «Εισαγωγή Excel».'}</p>}
        </section>)}
      </div>
    </div>
  )
}
