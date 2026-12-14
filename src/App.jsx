import { save } from '@tauri-apps/plugin-dialog'
import { writeFile, writeTextFile } from '@tauri-apps/plugin-fs'
import { enable } from '@tauri-apps/plugin-autostart'
import logo from './assets/logo.png'
import taskCompleteSoundFile from './assets/sounds/task-complete.mp3'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DndContext, DragOverlay, MouseSensor, TouchSensor, closestCenter, pointerWithin, useDroppable, useSensor, useSensors } from '@dnd-kit/core'
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { supabase } from './supabaseClient'
import { deleteTasksInBatches } from './deleteTasksInBatches'
import { NOTE_IMAGE_BUCKET, uploadNoteImage, prepareNoteImage, removeAbandonedNoteImage, requestNoteImageCleanup } from './noteImages'
import { NOTE_IMAGE_MAX_COUNT, getNoteImagePaths } from './noteImageRules'
import { createNoteImagesArchive } from './noteImageArchive'
import { mergeNoteSnapshot, mergeTaskSnapshot, upsertTaskRows } from './realtimeSnapshot'
import { canRenameTaskTitle as hasTaskTitlePermission } from './taskTitlePermissions'
import SheetTaskTable from './SheetTaskTable'
import { buildSheetTitle, getSheetRowKey } from './sheetImport'
import { groupSheetStaff, normalizeSheetContactName } from './sheetSort'
import { getLocalSheetDate, getMissingCompletionStaff, getSheetCompletionRoute, RETURN_SHEET_ROLES } from './sheetCompletion'
import { buildSheetExportWorkbook, getSheetExportLists } from './sheetExport'
import { clampUiScale, stepUiScale } from './uiZoom'
import './App.css'

import { isTauri } from '@tauri-apps/api/core'
import { getVersion } from '@tauri-apps/api/app'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { checkForUpdates } from './tauriUpdates'
import JsBarcode from "jsbarcode";

const LIST_DND_PREFIX = 'list:'
const TASK_DND_PREFIX = 'task:'
const TASK_LIST_DROP_PREFIX = 'tasklist:'
const MOBILE_BREAKPOINT = 1024
const ADMIN_LOGS_EMAIL = 'eshop@vrontinos.gr'
const TRASH_SHEET_ROLES = ['returns', 'service', 'completed']
function isDesktopApp() {
  return (
    isTauri() ||
    Boolean(window.__TAURI__) ||
    Boolean(window.__TAURI_INTERNALS__) ||
    navigator.userAgent.toLowerCase().includes('tauri')
  )
}

function getIsTouchDevice() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false

  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    navigator.msMaxTouchPoints > 0
  )
}

function getListDndId(id) {
  return `${LIST_DND_PREFIX}${id}`
}

function getTaskDndId(id) {
  return `${TASK_DND_PREFIX}${id}`
}

function getTaskListDropId(id) {
  return `${TASK_LIST_DROP_PREFIX}${id}`
}

function parseDndId(value) {
  const id = String(value || '')

  if (id.startsWith(LIST_DND_PREFIX)) {
    return { type: 'list', rawId: id.slice(LIST_DND_PREFIX.length) }
  }

  if (id.startsWith(TASK_DND_PREFIX)) {
    return { type: 'task', rawId: id.slice(TASK_DND_PREFIX.length) }
  }

  if (id.startsWith(TASK_LIST_DROP_PREFIX)) {
    return { type: 'task-list-target', rawId: id.slice(TASK_LIST_DROP_PREFIX.length) }
  }

  return { type: null, rawId: id }
}

function normalizeId(rawId) {
  if (/^\d+$/.test(String(rawId))) {
    return Number(rawId)
  }
  return rawId
}

function autoResizeTextarea(element) {
  if (!element) return

  // 🔥 reset τελείως το height
  element.style.height = '0px'

  // 🔥 force reflow (πολύ σημαντικό για mobile)
  element.offsetHeight

  // 🔥 βάλε σωστό ύψος
  element.style.height = `${element.scrollHeight}px`
}

function getTaskTimerSeconds(task) {
  const savedSeconds = Number(task?.timer_elapsed_seconds) || 0

  if (!task?.timer_started_at || task?.completed) {
    return savedSeconds
  }

  const startedAt = new Date(task.timer_started_at).getTime()
  if (!Number.isFinite(startedAt)) return savedSeconds

  return savedSeconds + Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
}

function formatTaskTimer(seconds) {
  const safeSeconds = Math.max(0, Number(seconds) || 0)

  const days = Math.floor(safeSeconds / 86400)
  const hours = Math.floor((safeSeconds % 86400) / 3600)
  const minutes = Math.floor((safeSeconds % 3600) / 60)

  const parts = []

  if (days > 0) parts.push(`${days}μ`)
  if (hours > 0 || days > 0) parts.push(`${hours}ω`)
  parts.push(`${minutes}λ`)

  return parts.join(' ')
}

function TaskListDropZone({ listId, disabled, className = '', children, forceActive = false }) {
  const { isOver, setNodeRef, active } = useDroppable({
    id: getTaskListDropId(listId),
    disabled,
  })

  const isTaskOver =
    forceActive || (isOver && String(active?.id || '').startsWith(TASK_DND_PREFIX))

  return (
    <div
      ref={setNodeRef}
      data-task-over={isTaskOver ? 'true' : 'false'}
      className={`${className} ${isTaskOver ? 'task-drop-active' : ''}`.trim()}
    >
      {children}
    </div>
  )
}

function SortableListItem({
  list,
  isActive,
  isDraggingNative,
  incompleteCount,
  completedCount,
  onClick,
  onContextMenu,
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: getListDndId(list.id) })

  const style = {
    transform: transform ? CSS.Transform.toString({ ...transform, x: 0 }) : undefined,
    transition,
  }

  return (
    <button
      ref={setNodeRef}
      style={style}
      className={`list-button ${isActive ? 'active' : ''} ${isDragging || isDraggingNative ? 'dragging' : ''}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      type="button"
      title="Σύρε λίστα για αλλαγή σειράς ή εργασία για μεταφορά εδώ"
      {...attributes}
      {...listeners}
    >
      <span className="list-button-left">
        <span className="list-grip">≡</span>
        <span className="list-name-text">{list.name}</span>
      </span>

      <div className="list-count-group">
        {incompleteCount > 0 && (
          <span className="list-count-badge incomplete" title="Μη ολοκληρωμένες">
            {incompleteCount}
          </span>
        )}

        {completedCount > 0 && (
          <span className="list-count-badge completed" title="Ολοκληρωμένες">
            {completedCount}
          </span>
        )}
      </div>
    </button>
  )
}



function SortableTaskItem({
  task,
  isActive,
  isSelected,
  isOffline,
  isSearchMode,
  isTouchDevice,
  onClick,
  onContextMenu,
  onToggleCompleted,
  onToggleStore,
  onToggleSkroutz,
  onToggleWeighing,
  onDeleteSwipe,
  onMobileLongPress,
}) {

  const [swipeOffset, setSwipeOffset] = useState(0)
  const [isSwiping, setIsSwiping] = useState(false)
  const [swipePassedThreshold, setSwipePassedThreshold] = useState(false)

  const touchStartXRef = useRef(0)
  const touchStartYRef = useRef(0)

  const swipeOffsetRef = useRef(0)
  const swipeLockedRef = useRef(false)
  const swipeStartedRef = useRef(false)

  const isTouchInput = isTouchDevice

  const swipeEnabled = isTouchInput && !isSearchMode && !isOffline
  const mobileDragEnabled = isTouchInput && !isOffline && !isSearchMode && isSelected

const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
  useSortable({
    id: getTaskDndId(task.id),
    disabled: isOffline || isSwiping,
  })

const safeListeners = listeners || {}
const dndOnTouchStart = safeListeners.onTouchStart
const { onTouchStart: _ignoredDndTouchStart, ...restListeners } = safeListeners
const showMobileSelectionDot = isTouchInput && isSelected

  const MAX_SWIPE = 96
  const DELETE_THRESHOLD = 72
  const longPressTimerRef = useRef(null)
  const longPressTriggeredRef = useRef(false)
useEffect(() => {
  return () => {
    clearLongPressTimer()
  }
}, [])

  function resetSwipeState() {
    swipeOffsetRef.current = 0
    swipeLockedRef.current = false
    swipeStartedRef.current = false
    setSwipeOffset(0)
    setIsSwiping(false)
    setSwipePassedThreshold(false)
  }

  function clearLongPressTimer() {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  function startLongPressTimer() {
    if (!isTouchInput || isOffline || isSearchMode) return

    clearLongPressTimer()
    longPressTriggeredRef.current = false

    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true
      if (typeof onMobileLongPress === 'function') {
        onMobileLongPress(task)
      }
    }, 330)
  }

  async function commitSwipeDelete() {
    resetSwipeState()
    if (typeof onDeleteSwipe === 'function') {
      await onDeleteSwipe(task.id)
    }
  }

    function handleTouchStart(event) {
    if (event.touches.length !== 1) return

    startLongPressTimer()

    if (!swipeEnabled) return

    const touch = event.touches[0]
    touchStartXRef.current = touch.clientX
    touchStartYRef.current = touch.clientY
    swipeLockedRef.current = false
    swipeStartedRef.current = false
  }

      function handleTouchMove(event) {
    if (event.touches.length !== 1) return

    const touch = event.touches[0]
    const deltaX = touch.clientX - touchStartXRef.current
    const deltaY = touch.clientY - touchStartYRef.current
    const absX = Math.abs(deltaX)
    const absY = Math.abs(deltaY)

    if (absX >= 8 || absY >= 8) {
      clearLongPressTimer()
    }

    if (!swipeEnabled) return

    if (!swipeLockedRef.current) {
      if (absX < 8 && absY < 8) return

      if (absX > absY && deltaX < 0) {
        swipeLockedRef.current = true
        swipeStartedRef.current = true
        setIsSwiping(true)
      } else {
        swipeLockedRef.current = true
        swipeStartedRef.current = false
        return
      }
    }

    if (!swipeStartedRef.current) return

    event.preventDefault()

    const nextOffset = Math.max(-MAX_SWIPE, Math.min(0, deltaX))
    swipeOffsetRef.current = nextOffset
    setSwipeOffset(nextOffset)
    setSwipePassedThreshold(Math.abs(nextOffset) >= DELETE_THRESHOLD)
  }

  function handleTouchEnd() {
    clearLongPressTimer()

    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false
      resetSwipeState()
      return
    }

    if (!swipeEnabled) return

    if (!swipeStartedRef.current) {
      resetSwipeState()
      return
    }

    if (Math.abs(swipeOffsetRef.current) >= DELETE_THRESHOLD) {
      void commitSwipeDelete()
      return
    }

    resetSwipeState()
  }

  function handleTouchCancel() {
    clearLongPressTimer()
    longPressTriggeredRef.current = false

    if (!swipeEnabled) return
    resetSwipeState()
  }

   const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0 : 1,
  }

    const contentStyle = swipeEnabled
    ? {
        transform: `translateX(${swipeOffset}px)`,
        opacity: isDragging ? 0 : 1 - Math.min(Math.abs(swipeOffset) / DELETE_THRESHOLD, 1) * 0.45,
        transition: isSwiping ? 'none' : 'transform 180ms ease, opacity 180ms ease',
      }
    : isDragging
      ? { opacity: 0 }
      : undefined

 return (
  <div
    ref={setNodeRef}
    data-task-id={String(task.id)}
    style={style}
className={`task-swipe-shell ${swipeEnabled ? 'task-swipe-enabled' : ''} ${swipePassedThreshold ? 'task-swipe-threshold' : ''}`}
  >
      {swipeEnabled && (
        <div className="task-swipe-delete-bg" aria-hidden="true">
          <span className="task-swipe-delete-icon">🗑</span>
        </div>
      )}

            <div
className={`task-item task-swipe-content ${
  isSelected ? 'task-item-selected' : ''
} ${
  isActive ? 'task-item-active' : ''
} ${
  isSwiping ? 'task-item-swiping' : ''
} ${
  !isDragging && task.needs_weighing ? 'task-weighing-active' : ''
}`}
        style={contentStyle}
                onClick={(event) => {
          if (longPressTriggeredRef.current) {
            longPressTriggeredRef.current = false
            event.preventDefault()
            event.stopPropagation()
            return
          }
          onClick(event)
        }}
        onContextMenu={(event) => {
  if (isTouchInput) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  onContextMenu(event)
}}
        onTouchStart={(event) => {
          handleTouchStart(event)
          dndOnTouchStart?.(event)
        }}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        title={
          isSearchMode
            ? 'Εμφάνιση αποτελέσματος αναζήτησης'
            : 'Κλικ για επιλογή • Δεξί κλικ για μενού • Σύρε για αλλαγή σειράς ή σε λίστα για μεταφορά'
        }
        {...attributes}
        {...restListeners}
      >
<span
          className={`round-checkbox task-select-indicator ${task.completed ? 'is-completed' : ''} ${showMobileSelectionDot ? 'is-selected' : ''}`}
          onPointerDown={(e) => {
            e.stopPropagation()
          }}
          onMouseDown={(e) => {
            e.stopPropagation()
          }}
 onClick={(e) => {
            e.stopPropagation()

            if (isTouchInput && isSelected) {
              onClick(e)
              return
            }

            onToggleCompleted(task)
          }}
          role="checkbox"
          aria-checked={task.completed}
          tabIndex={-1}
        />

        <div className="task-text-block">
          <span className={`task-title ${task.completed ? 'completed' : ''}`}>
            {task.title}
          </span>

{(task.notes_count > 0 || task.barcode) && (
  <div className="task-meta-line">
    {task.notes_count > 0 && (
      <span
        className="task-notes-count"
        title={task.notes_count === 1 ? '1 σημείωση' : `${task.notes_count} σημειώσεις`}
      >
        <img src="/note.png" className="task-notes-icon" alt="" />
        <span>{task.notes_count}</span>
      </span>
    )}

    {task.barcode && (
      <span
        className="task-barcode-badge"
        title={`Barcode: ${task.barcode}`}
      >
        <span className="task-barcode-label">Barcode:</span>
        <span className="task-barcode-value">{task.barcode}</span>
      </span>
    )}
  </div>
)}
          {isSearchMode && (
            <span className="task-list-label">Λίστα: {task.list_name || '—'}</span>
          )}
                  <div className="task-flag-row">
                <button
          type="button"
          className={`weight-toggle store-toggle ${task.is_store ? 'on' : ''}`}
          onPointerDown={(e) => {
            e.stopPropagation()
          }}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => onToggleStore(task, e)}
          title="Παραλαβή από Κατάστημα"
          disabled={isOffline}
        >
          <img src="/store.png" alt="Κατάστημα" className="flag-icon" />
        </button>

        <button
          type="button"
          className={`weight-toggle skroutz-toggle ${task.is_skroutz ? 'on' : ''}`}
          onPointerDown={(e) => {
            e.stopPropagation()
          }}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => onToggleSkroutz(task, e)}
          title="Παραγγελία Skroutz"
          disabled={isOffline}
        >
          <img src="/skroutz.png" alt="Skroutz" className="flag-icon" />
        </button>

        <button
          type="button"
          className={`weight-toggle weighing-toggle ${task.needs_weighing ? 'on' : ''}`}
          onPointerDown={(e) => {
            e.stopPropagation()
          }}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => onToggleWeighing(task, e)}
          title="Για Ογκομέτρηση"
          disabled={isOffline}
        >
          <img src="/scale.png" alt="Ογκομέτρηση" className="flag-icon" />
        </button>
        </div>
      </div>
    </div>
</div>
  )
}

function NoteImage({ path, onOpen }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    let timer

    async function load() {
      const { data, error: signedError } = await supabase.storage
        .from(NOTE_IMAGE_BUCKET).createSignedUrl(path, 3600)
      if (!active) return
      if (signedError) {
        setError(true)
        return
      }
      setUrl(data.signedUrl)
      setError(false)
      timer = window.setTimeout(load, 50 * 60 * 1000)
    }

    void load()
    return () => { active = false; window.clearTimeout(timer) }
  }, [path, retry])

  if (error) return <button type="button" className="note-image-retry" onClick={(event) => {
    event.stopPropagation()
    setRetry((value) => value + 1)
  }}>Επανάληψη φόρτωσης εικόνας</button>
  if (!url) return <span className="note-image-loading">Φόρτωση εικόνας…</span>

  return <button type="button" className="note-image-thumbnail" onClick={(event) => {
    event.stopPropagation()
    onOpen(url)
  }} aria-label="Άνοιγμα εικόνας σημείωσης">
    <img src={url} alt="Εικόνα σημείωσης" loading="lazy" />
  </button>
}

function SwipeableNoteItem({
  note,
  isOffline,
  isMobile,
  isTouchDevice,
  isEditing,
  editingValue,
  onStartEdit,
  onContextMenu,
  onToggleCompleted,
  onChangeEditingValue,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onDeleteSwipe,
  onAttachImage,
  onRemoveImage,
  onDownloadAllImages,
  onOpenImage,
  imageUploading,
  imageDownloading,
}) {
  const [swipeOffset, setSwipeOffset] = useState(0)
  const [isSwiping, setIsSwiping] = useState(false)
  const [swipePassedThreshold, setSwipePassedThreshold] = useState(false)

  const touchStartXRef = useRef(0)
  const touchStartYRef = useRef(0)
  const swipeOffsetRef = useRef(0)
  const swipeLockedRef = useRef(false)
  const swipeStartedRef = useRef(false)
  const suppressClickRef = useRef(false)

  const MAX_SWIPE = 96
  const DELETE_THRESHOLD = 72
  const swipeEnabled = isTouchDevice && !isOffline && !isEditing

  function resetSwipeState() {
    swipeOffsetRef.current = 0
    swipeLockedRef.current = false
    swipeStartedRef.current = false
    setSwipeOffset(0)
    setIsSwiping(false)
    setSwipePassedThreshold(false)
  }

  async function commitSwipeDelete() {
    resetSwipeState()
    if (typeof onDeleteSwipe === 'function') {
      await onDeleteSwipe(note.id)
    }
  }

  function handleTouchStart(event) {
    if (!swipeEnabled || event.touches.length !== 1) return

    const touch = event.touches[0]
    touchStartXRef.current = touch.clientX
    touchStartYRef.current = touch.clientY
    swipeLockedRef.current = false
    swipeStartedRef.current = false
  }

  function handleTouchMove(event) {
    if (!swipeEnabled || event.touches.length !== 1) return

    const touch = event.touches[0]
    const deltaX = touch.clientX - touchStartXRef.current
    const deltaY = touch.clientY - touchStartYRef.current
    const absX = Math.abs(deltaX)
    const absY = Math.abs(deltaY)

    if (!swipeLockedRef.current) {
      if (absX < 8 && absY < 8) return

      if (absX > absY && deltaX < 0) {
        swipeLockedRef.current = true
        swipeStartedRef.current = true
        setIsSwiping(true)
      } else {
        swipeLockedRef.current = true
        swipeStartedRef.current = false
        return
      }
    }

    if (!swipeStartedRef.current) return

    event.preventDefault()

    const nextOffset = Math.max(-MAX_SWIPE, Math.min(0, deltaX))
    swipeOffsetRef.current = nextOffset
    setSwipeOffset(nextOffset)
    setSwipePassedThreshold(Math.abs(nextOffset) >= DELETE_THRESHOLD)
  }

  function handleTouchEnd() {
    if (!swipeEnabled) return

    if (!swipeStartedRef.current) {
      resetSwipeState()
      return
    }

    suppressClickRef.current = true
    window.setTimeout(() => { suppressClickRef.current = false }, 450)

    if (Math.abs(swipeOffsetRef.current) >= DELETE_THRESHOLD) {
      void commitSwipeDelete()
      return
    }

    resetSwipeState()
  }

  function handleTouchCancel() {
    if (!swipeEnabled) return
    resetSwipeState()
  }

  const contentStyle = swipeEnabled
    ? {
        transform: `translateX(${swipeOffset}px)`,
        opacity: 1 - Math.min(Math.abs(swipeOffset) / DELETE_THRESHOLD, 1) * 0.45,
        transition: isSwiping ? 'none' : 'transform 180ms ease, opacity 180ms ease',
      }
    : undefined
  const imagePaths = getNoteImagePaths(note)

  return (
    <div
      className={`note-swipe-shell ${swipeEnabled ? 'note-swipe-enabled' : ''} ${swipePassedThreshold ? 'note-swipe-threshold' : ''}`}
    >
      {swipeEnabled && (
        <div className="note-swipe-delete-bg" aria-hidden="true">
          <span className="note-swipe-delete-icon">🗑</span>
        </div>
      )}

      <div
        className={`note-item note-swipe-content ${note.completed ? 'note-item-completed' : ''} ${isSwiping ? 'note-item-swiping' : ''} ${imagePaths.length ? 'note-item-has-images' : ''}`}
        style={contentStyle}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }

          if (!isSwiping && !isEditing) {
            onStartEdit(note)
          }
        }}
        onContextMenu={(event) => {
          if (isTouchDevice) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          onContextMenu(event, note)
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        title={isMobile ? 'Swipe αριστερά για διαγραφή • Κλικ για επεξεργασία' : 'Κλικ για επεξεργασία • Δεξί κλικ για μενού'}
      >
        <img src="/note.png" className="note-icon" alt="" />

        {isEditing ? (
          <textarea
            className="note-inline-input"
            value={editingValue}
            rows={1}
            onChange={(e) => {
              onChangeEditingValue(e.target.value)
              autoResizeTextarea(e.target)
            }}
            onBlur={() => onCommitInlineEdit(note.id)}
            onFocus={(e) => {
              e.target.select()
              autoResizeTextarea(e.target)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                onCommitInlineEdit(note.id)
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                onCancelInlineEdit(note.id, '')
              }
            }}
            autoFocus
            onClick={(e) => e.stopPropagation()}
            disabled={isOffline}
            ref={(el) => {
              if (el) autoResizeTextarea(el)
            }}
          />
        ) : (
          note.content && <span className={note.completed ? 'completed' : ''}>{note.content}</span>
        )}
        {imagePaths.length > 0 && <div className="note-image-gallery" onClick={(event) => event.stopPropagation()}>
          {imagePaths.map((path) => <div key={path} className="note-image-tile">
            <NoteImage path={path} onOpen={(url) => {
              if (suppressClickRef.current) { suppressClickRef.current = false; return }
              onOpenImage(url)
            }} />
            {!isOffline && <button type="button" className="note-image-remove-saved"
              aria-label="Αφαίρεση εικόνας από τη σημείωση" disabled={imageUploading}
              onTouchStart={(event) => event.stopPropagation()} onTouchMove={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); onRemoveImage(note, path) }}>×</button>}
          </div>)}
        </div>}
        <div className="note-image-actions" onClick={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()} onTouchMove={(event) => event.stopPropagation()}>
          {!isOffline && <label className="note-image-attach note-image-attach-existing" title="Προσθήκη εικόνων">
            <input type="file" accept="image/*,.heic,.heif" multiple
              disabled={imageUploading || imagePaths.length >= NOTE_IMAGE_MAX_COUNT}
              onChange={(event) => {
                const files = Array.from(event.target.files || [])
                event.target.value = ''
                if (files.length) onAttachImage(note, files)
              }} />
            {imageUploading ? '…' : '📎'}
          </label>}
          {imagePaths.length > 0 && <button type="button" className="note-image-download-all"
            disabled={isOffline || imageDownloading}
            onClick={() => onDownloadAllImages(note)}>
            {imageDownloading ? 'Ετοιμασία…' : '⬇ Λήψη όλων'}
          </button>}
        </div>
      </div>
    </div>
  )
}

function AdminLogsPanel({
  search,
  setSearch,
  dateFrom,
  setDateFrom,
  dateTo,
  setDateTo,
  results,
  loading,
  error,
  onClose,
  onDownloadAll,
  onDownloadTask,
  downloading,
}) {
  const trimmedSearch = search.trim()
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark'

  const panelBg = isDark ? '#0b1220' : '#ffffff'
  const softBg = isDark ? '#0f172a' : '#f8fafc'
  const textColor = isDark ? '#e5e7eb' : '#111827'
  const mutedColor = isDark ? '#94a3b8' : '#64748b'
  const borderColorBase = isDark ? '#1f2937' : '#e5e7eb'
  const inputBg = isDark ? '#020617' : '#ffffff'

  const [openGroups, setOpenGroups] = useState({})

  const toggleGroup = (groupKey) => {
    setOpenGroups((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }))
  }

  const getTaskColor = (taskKey) => {
    let hash = 0

    for (let i = 0; i < taskKey.length; i += 1) {
      hash = taskKey.charCodeAt(i) + ((hash << 5) - hash)
    }

    const colors = [
      { bg: '#fee2e2', border: '#dc2626' },
      { bg: '#ffedd5', border: '#ea580c' },
      { bg: '#fef9c3', border: '#ca8a04' },
      { bg: '#dcfce7', border: '#16a34a' },
      { bg: '#ccfbf1', border: '#0d9488' },
      { bg: '#e0f2fe', border: '#0284c7' },
      { bg: '#e0e7ff', border: '#4f46e5' },
      { bg: '#f3e8ff', border: '#9333ea' },
      { bg: '#fce7f3', border: '#db2777' },
      { bg: '#f1f5f9', border: '#475569' },
      { bg: '#ecfccb', border: '#65a30d' },
      { bg: '#ffe4e6', border: '#e11d48' },
    ]

    const index = Math.abs(hash) % colors.length

    return {
      bgColor: isDark ? colors[index].border + '22' : colors[index].bg,
      borderColor: colors[index].border,
    }
  }

const getEventBadgeStyle = (eventType) => {
  const type = String(eventType || '').toLowerCase()

  const map = {
    // TASKS
    task_created: { bg: '#dbeafe', color: '#1d4ed8', label: 'TASK_CREATED' },
    task_updated: { bg: '#e0e7ff', color: '#4338ca', label: 'TASK_UPDATED' },
    task_moved: { bg: '#fef3c7', color: '#92400e', label: 'TASK_MOVED' },
    task_deleted: { bg: '#fee2e2', color: '#991b1b', label: 'TASK_DELETED' },
    task_completed: { bg: '#ccfbf1', color: '#0f766e', label: 'TASK_DONE' },
    task_uncompleted: { bg: '#e5e7eb', color: '#374151', label: 'TASK_UNDONE' },

    // NOTES
    note_created: { bg: '#f3e8ff', color: '#7e22ce', label: 'NOTE_CREATED' },
    note_updated: { bg: '#ede9fe', color: '#5b21b6', label: 'NOTE_UPDATED' },
    note_deleted: { bg: '#fee2e2', color: '#991b1b', label: 'NOTE_DELETED' },

    // LISTS
    list_created: { bg: '#dcfce7', color: '#166534', label: 'LIST_CREATED' },
    list_renamed: { bg: '#fef3c7', color: '#92400e', label: 'LIST_RENAMED' },
    list_deleted: { bg: '#fee2e2', color: '#991b1b', label: 'LIST_DELETED' },
  }

  return (
    map[type] || {
      bg: '#f1f5f9',
      color: '#475569',
      label: (eventType || 'LOG').toUpperCase(),
    }
  )
}
  const groupedResults = results.reduce((groups, log) => {
    const groupKey = String(log.task_id || log.task_title || log.list_name || 'no-task')
    const existingGroup = groups.find((group) => group.key === groupKey)

    if (existingGroup) {
      existingGroup.logs.push(log)
    } else {
      groups.push({
        key: groupKey,
        task_id: log.task_id,
        task_title: log.task_title,
        list_name: log.list_name,
        logs: [log],
      })
    }

    return groups
  }, [])

  const getGroupCreatedInfo = (logs) => {
  const createLog = logs.find((log) => {
    const type = String(log.event_type || '').toLowerCase()
    return type.includes('create') || type.includes('add')
  })

  if (createLog) {
    return createLog.created_at_greece
  }

  return logs[logs.length - 1]?.created_at_greece || '-'
}

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'rgba(0,0,0,.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 10 }}>
      <div style={{ width: 'min(980px, 100%)', maxHeight: '92vh', background: panelBg, color: textColor, borderRadius: 16, overflow: 'hidden', display: 'flex', flexDirection: 'column', border: `1px solid ${borderColorBase}`, boxShadow: '0 24px 70px rgba(0,0,0,.35)' }}>

        <div style={{ padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, borderBottom: `1px solid ${borderColorBase}`, background: softBg }}>
  <strong style={{ fontSize: 14 }}>Αναζήτηση Logs</strong>

  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>

    <button
  className="theme-toggle"
  type="button"
  onClick={() => onDownloadAll()}
  disabled={downloading}
  style={{
    fontSize: 11,
    padding: '5px 9px',
    opacity: downloading ? 0.7 : 1,
  }}
>
  {downloading ? 'Ετοιμάζω...' : 'PDF'}
</button>

    <button
      className="theme-toggle"
      type="button"
      onClick={onClose}
    >
      Κλείσιμο
    </button>

  </div>
</div>

        <div style={{ padding: 12, borderBottom: `1px solid ${borderColorBase}` }}>
<input
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Αναζήτηση..."
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '10px 12px',
              fontSize: 13,
              background: inputBg,
              color: textColor,
              border: `1px solid ${borderColorBase}`,
              borderRadius: 10,
              outline: 'none',
            }}
          />

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8, marginTop: 10 }}>
            <label style={{ fontSize: 11, color: mutedColor }}>
              Από
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: 8,
                  marginTop: 4,
                  fontSize: 11,
                  borderRadius: 8,
                  background: inputBg,
                  color: textColor,
                  border: `1px solid ${borderColorBase}`,
                  colorScheme: isDark ? 'dark' : 'light',
                }}
              />
            </label>

            <label style={{ fontSize: 11, color: mutedColor }}>
              Έως
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: 8,
                  marginTop: 4,
                  fontSize: 11,
                  borderRadius: 8,
                  background: inputBg,
                  color: textColor,
                  border: `1px solid ${borderColorBase}`,
                  colorScheme: isDark ? 'dark' : 'light',
                }}
              />
            </label>
          </div>
        </div>

        <div style={{ overflow: 'auto', padding: 12 }}>
          {trimmedSearch.length < 2 && <div style={{ fontSize: 12, color: mutedColor }}>Γράψε τουλάχιστον 2 χαρακτήρες.</div>}
          {loading && <div style={{ fontSize: 12, color: mutedColor }}>Ψάχνω...</div>}
          {error && <div style={{ fontSize: 12, color: isDark ? '#fca5a5' : '#dc2626' }}>{error}</div>}
          {trimmedSearch.length >= 2 && !loading && !error && results.length === 0 && <div style={{ fontSize: 12, color: mutedColor }}>Δεν βρέθηκαν logs.</div>}

          <div style={{ display: 'grid', gap: 10 }}>
            {groupedResults.map((group) => {
              const taskKey = String(group.task_id || group.task_title || group.list_name || group.key)
              const { bgColor, borderColor } = getTaskColor(taskKey)
              const isOpen = !!openGroups[group.key]
              const createdInfo = getGroupCreatedInfo(group.logs)

              return (
                <section
                  key={group.key}
                  style={{
                    border: `1px solid ${isDark ? '#334155' : '#cbd5e1'}`,
                    borderLeft: `6px solid ${borderColor}`,
                    borderRadius: 13,
                    background: bgColor,
                    overflow: 'hidden',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 12,
                      border: 0,
                      borderBottom: isOpen ? `1px solid ${isDark ? '#334155' : 'rgba(15,23,42,.12)'}` : 'none',
                      background: isDark ? 'rgba(2,6,23,.55)' : 'rgba(255,255,255,.55)',
                      color: textColor,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontWeight: 800, overflowWrap: 'anywhere' }}>
                        <span style={{ marginRight: 7, color: textColor }}>
                          {isOpen ? '▼' : '▶'}
                        </span>
                        {group.task_title
  ? group.task_id
    ? `#${group.task_id} · ${group.task_title}`
    : `${group.task_title} (Διαγραμμένη)`
  : 'Χωρίς εργασία'}
                      </div>

                      <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 10, fontWeight: 600, color: isDark ? '#cbd5e1' : '#475569' }}>
                        <span>{createdInfo}</span>
                        {group.list_name && <span>Λίστα: {group.list_name}</span>}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>

  <span
    style={{
      flexShrink: 0,
      padding: '3px 8px',
      fontSize: 10,
      borderRadius: 999,
      border: `1px solid ${borderColorBase}`,
      background: isDark ? '#020617' : '#ffffff',
      fontWeight: 800,
    }}
  >
    {group.logs.length}
  </span>

  <button
    type="button"
    className="theme-toggle"
    onClick={(e) => {
      e.stopPropagation()
      onDownloadTask(group.logs, group)
    }}
    style={{
      flexShrink: 0,
      fontSize: 9,
      padding: '3px 7px',
    }}
  >
    PDF
  </button>

</div>
                  </button>

                  {isOpen && (
                    <div style={{ display: 'grid', gap: 1 }}>
                      {[...group.logs].reverse().map((log) => {
                        const badge = getEventBadgeStyle(log.event_type)

                        return (
                          <div
                            key={log.id}
                            style={{
                              padding: '9px 12px',
                              background: isDark ? 'rgba(2,6,23,.18)' : 'rgba(255,255,255,.35)',
                              borderTop: `1px solid ${isDark ? 'rgba(148,163,184,.13)' : 'rgba(15,23,42,.08)'}`,
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                              <div style={{ fontSize: 10, fontWeight: 500, color: mutedColor }}>
                                {log.created_at_greece}
                              </div>

<span
  style={{
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: 16,           // 👈 πιο μικρό ύψος
    minWidth: 85,         // 👈 ίδιο πλάτος αλλά πιο compact
    padding: '0 8px',
    borderRadius: '999px',
    fontSize: 8,          // 👈 πιο μικρά γράμματα
    fontWeight: 700,
    letterSpacing: '0.3px',
    background: badge.bg,
    color: badge.color,
    lineHeight: 1,
    whiteSpace: 'nowrap',
    textAlign: 'center',
  }}
>
  {badge.label}
</span>
                            </div>

                            <div style={{ marginTop: 5, fontSize: 11, lineHeight: 1.3, fontWeight: 400, color: textColor, overflowWrap: 'anywhere' }}>
                              {log.description || log.event_type}
                            </div>
<div
  style={{
    marginTop: 4,
    fontSize: 10,
    fontWeight: 600,
    color: mutedColor,
    overflowWrap: 'anywhere'
  }}
>
  Χρήστης: {log.actor_email || '-'}
</div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        </div>

      </div>
    </div>
  )
}

function App() {


async function confirmAction(message, { requireNative = false } = {}) {
  try {
    if (window.__TAURI_INTERNALS__) {
      const dialog = await import('@tauri-apps/plugin-dialog')

      const ok = await dialog.confirm(message, {
        title: 'Επιβεβαίωση',
        kind: 'warning',
      })

      return ok === true
    }
  } catch (error) {
    console.error('Tauri confirm failed:', error)
    if (requireNative) {
      window.alert('Δεν άνοιξε η επιβεβαίωση. Το όνομα δεν άλλαξε. Δοκίμασε ξανά.')
      return false
    }
  }

  return window.confirm(message)
}

  const [session, setSession] = useState(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [bulkProgress, setBulkProgress] = useState(null)
  const [bulkDeleteNotice, setBulkDeleteNotice] = useState(null)
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashList, setTrashList] = useState(null)
  const [trashRows, setTrashRows] = useState([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [trashHasMore, setTrashHasMore] = useState(false)
  const [trashError, setTrashError] = useState('')
  const [trashRestoringId, setTrashRestoringId] = useState(null)

  const [authMode, setAuthMode] = useState('signin')
  const [showCompletedTasks, setShowCompletedTasks] = useState(true)
const [authEmail, setAuthEmail] = useState(() => localStorage.getItem('savedLoginEmail') || '')
const [authPassword, setAuthPassword] = useState(() => localStorage.getItem('savedLoginPassword') || '')
const [rememberLogin, setRememberLogin] = useState(() => localStorage.getItem('rememberLogin') === 'true')
const [autoLoginTried, setAutoLoginTried] = useState(false)
const [resetCooldown, setResetCooldown] = useState(0)
const [splashReady, setSplashReady] = useState(false)
const [isUserMenuOpen, setIsUserMenuOpen] = useState(false)
  const [authResetLoading, setAuthResetLoading] = useState(false)
  const [authError, setAuthError] = useState('')
  const [authMessage, setAuthMessage] = useState('')
  const [appVersion, setAppVersion] = useState('')


  const [isTaskActionsMenuOpen, setIsTaskActionsMenuOpen] = useState(false)
const [isMobileSortMenuOpen, setIsMobileSortMenuOpen] = useState(false)
const [isMobileTaskMoveMenuOpen, setIsMobileTaskMoveMenuOpen] = useState(false)
  const [isOffline, setIsOffline] = useState(() => !navigator.onLine)
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= MOBILE_BREAKPOINT)
  const [isTouchDevice, setIsTouchDevice] = useState(() => getIsTouchDevice())

const userMenuRef = useRef(null)

useEffect(() => {
  function handleUserMenuOutsideClick(e) {
    if (!isUserMenuOpen) return

    if (
      userMenuRef.current &&
      !userMenuRef.current.contains(e.target)
    ) {
      setIsUserMenuOpen(false)
    }
  }

  document.addEventListener('mousedown', handleUserMenuOutsideClick)
  document.addEventListener('touchstart', handleUserMenuOutsideClick)

  return () => {
    document.removeEventListener('mousedown', handleUserMenuOutsideClick)
    document.removeEventListener('touchstart', handleUserMenuOutsideClick)
  }
}, [isUserMenuOpen])



  const mobileSelectionClearedDuringDragRef = useRef(false)
  const [mobileView, setMobileView] = useState(() => {
  return localStorage.getItem('lastMobileView') || 'lists'
})

// UI ZOOM (desktop only)
const [uiScale, setUiScale] = useState(() => {
  return clampUiScale(localStorage.getItem('ui-scale') || 1)
})
const lastWheelZoomAtRef = useRef(-Infinity)

const zoomIn = () => setUiScale((s) => stepUiScale(s, 1))
const zoomOut = () => setUiScale((s) => stepUiScale(s, -1))
const zoomReset = () => setUiScale(1)

const [mobileDirection, setMobileDirection] = useState('forward')

  const [theme, setTheme] = useState(() => localStorage.getItem('theme') || 'light')

  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem('sidebarWidth'))
    return Number.isFinite(saved) && saved >= 180 ? saved : 220
  })

  const [detailsWidth, setDetailsWidth] = useState(() => {
    const saved = Number(localStorage.getItem('detailsWidth'))
    return Number.isFinite(saved) && saved >= 260 ? saved : 320
  })

  const [isResizingSidebar, setIsResizingSidebar] = useState(false)
  const [isResizingDetails, setIsResizingDetails] = useState(false)

  const [lists, setLists] = useState([])
  const [selectedList, setSelectedList] = useState(null)
  const [selectedLists, setSelectedLists] = useState([])
  const [listSelectionAnchorId, setListSelectionAnchorId] = useState(null)
  const [currentListRole, setCurrentListRole] = useState('owner')
  const [tasks, setTasks] = useState([])
  const [allTasks, setAllTasks] = useState([])
  const [noteCountsByTask, setNoteCountsByTask] = useState({})
  const [sheetContactState, setSheetContactState] = useState({ ownerId: null, contact: [], completion: [] })

  const [loadingLists, setLoadingLists] = useState(true)
  const [loadingTasks, setLoadingTasks] = useState(false)

  const [syncStatus, setSyncStatus] = useState('connecting')
  const [lastSyncAt, setLastSyncAt] = useState(null)

  const [taskSearch, setTaskSearch] = useState('')
  const [listSortSettings, setListSortSettings] = useState(() => {
  try {
    const saved = localStorage.getItem('listSortSettings')
    return saved ? JSON.parse(saved) : {}
  } catch {
    return {}
  }
})

  const [newListName, setNewListName] = useState('')
  const [editingListName, setEditingListName] = useState(false)
  const [editingListValue, setEditingListValue] = useState('')

  const [newTaskTitle, setNewTaskTitle] = useState('')

  const [selectedTasks, setSelectedTasks] = useState([])
  const selectedTaskIdSet = useMemo(() => new Set(selectedTasks), [selectedTasks])
  const [selectionAnchorId, setSelectionAnchorId] = useState(null)

  const [activeTask, setActiveTask] = useState(null)
  const pendingSheetEditsRef = useRef(new Map())
  const sheetSaveQueuesRef = useRef(new Map())
  const [editingTaskTitle, setEditingTaskTitle] = useState(false)
  const [editingTaskValue, setEditingTaskValue] = useState('')
  const [importedTitleEditorId, setImportedTitleEditorId] = useState(null)

  function canRenameTaskTitle(task) {
    if (lists.find((list) => String(list.id) === String(task?.list_id))?.view_mode === 'sheet') return false
    return hasTaskTitlePermission(task, session?.user?.id, importedTitleEditorId)
  }

  useEffect(() => {
    let cancelled = false
    const userId = session?.user?.id
    if (!userId) return
    supabase.from('imported_task_title_editors').select('user_id').eq('user_id', userId)
      .then(({ data, error }) => {
        if (!cancelled) setImportedTitleEditorId(error ? null : data?.[0]?.user_id || null)
      })
    return () => { cancelled = true }
  }, [session?.user?.id])

  const [taskNotes, setTaskNotes] = useState([])
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesLoadError, setNotesLoadError] = useState(false)
  const [newNoteText, setNewNoteText] = useState('')
  const [pendingNoteImages, setPendingNoteImages] = useState([])
  const [pendingNoteImageUrls, setPendingNoteImageUrls] = useState([])
  const [imagePreparing, setImagePreparing] = useState(false)
  const imagePreparingRef = useRef(false)
  const imageSelectionGenerationRef = useRef(0)
  const [noteImageError, setNoteImageError] = useState('')
  const [noteSubmitting, setNoteSubmitting] = useState(false)
  const noteSubmittingRef = useRef(false)
  const [uploadingNoteId, setUploadingNoteId] = useState(null)
  const uploadingNoteIdsRef = useRef(new Set())
  const [downloadingNoteId, setDownloadingNoteId] = useState(null)
  const downloadingNoteRef = useRef(false)
  const [openNoteImageUrl, setOpenNoteImageUrl] = useState('')
  const [editingNoteId, setEditingNoteId] = useState(null)
  const [editingNoteValue, setEditingNoteValue] = useState('')
  useEffect(() => {
    imageSelectionGenerationRef.current += 1
    setPendingNoteImages([])
    setNoteImageError('')
    setOpenNoteImageUrl('')
  }, [activeTask?.id])

  useEffect(() => {
    const urls = pendingNoteImages.map((file) => URL.createObjectURL(file))
    setPendingNoteImageUrls(urls)
    return () => urls.forEach((url) => URL.revokeObjectURL(url))
  }, [pendingNoteImages])

  const [lastEditorEmail, setLastEditorEmail] = useState('')
  const [skroutzOrderInfo, setSkroutzOrderInfo] = useState(null)
  const [isAdminLogsOpen, setIsAdminLogsOpen] = useState(false)
  const [adminLogsSearch, setAdminLogsSearch] = useState('')
  const [adminLogsResults, setAdminLogsResults] = useState([])
  const [adminLogsLoading, setAdminLogsLoading] = useState(false)
  const [adminLogsError, setAdminLogsError] = useState('')
  const [adminLogsDateFrom, setAdminLogsDateFrom] = useState('')
  const [adminLogsDateTo, setAdminLogsDateTo] = useState('')
  const [adminLogsDownloading, setAdminLogsDownloading] = useState(false)
  const [contextMenu, setContextMenu] = useState(null)
  const [moveMenuOpen, setMoveMenuOpen] = useState(false)
  const [multiMoveMenuOpen, setMultiMoveMenuOpen] = useState(false)
  const [isMobileListNameModalOpen, setIsMobileListNameModalOpen] = useState(false)

  const [shareModalList, setShareModalList] = useState(null)
  const [pendingInvites, setPendingInvites] = useState([])
  const [invitesLoading, setInvitesLoading] = useState(false)
  const [inviteActionLoading, setInviteActionLoading] = useState(null)
  const [shareEmail, setShareEmail] = useState('')
  const [shareOwnerEmail, setShareOwnerEmail] = useState('')
  const [shareMembers, setShareMembers] = useState([])
  const [shareLoading, setShareLoading] = useState(false)
  const [shareSubmitting, setShareSubmitting] = useState(false)
  const [shareError, setShareError] = useState('')
  const [shareMessage, setShareMessage] = useState('')
  const [shareRemovingUserId, setShareRemovingUserId] = useState(null)

  const [draggedListId, setDraggedListId] = useState(null)
  const [draggedTaskId, setDraggedTaskId] = useState(null)
  const [draggedTaskIds, setDraggedTaskIds] = useState([])
  const [dropIndicator, setDropIndicator] = useState(null)
  const [taskDropListId, setTaskDropListId] = useState(null)
  const [taskReorderIndicator, setTaskReorderIndicator] = useState(null)
  const [activeDragId, setActiveDragId] = useState(null)
  const [activeOverId, setActiveOverId] = useState(null)

const appRef = useRef(null)
const mainRef = useRef(null)
const mobileSearchScrollTopRef = useRef(0)
const openedTaskFromMobileSearchRef = useRef(false)

useEffect(() => {
  if (!isTauri()) return

  getVersion()
    .then((version) => {
      setAppVersion(version)
    })
    .catch((error) => {
      console.error('Version error:', error)
    })

  const timer = setTimeout(() => {
    checkForUpdates()
  }, 3000)

  return () => clearTimeout(timer)
}, [])

useEffect(() => {
  if (bulkDeleteNotice?.type !== 'success') return

  const timer = window.setTimeout(() => setBulkDeleteNotice(null), 5000)
  return () => window.clearTimeout(timer)
}, [bulkDeleteNotice])

useEffect(() => {
  let cancelled = false

  async function loadSkroutzOrderInfo() {
    if (!activeTask?.id || !activeTask?.is_skroutz) {
      setSkroutzOrderInfo(null)
      return
    }

    const { data, error } = await supabase
      .from('skroutz_imported_items')
      .select('order_code')
      .eq('task_id', activeTask.id)
      .order('created_at', { ascending: false })
      .limit(1)

    if (cancelled) return

    if (error) {
      console.error(error)
      setSkroutzOrderInfo(null)
      return
    }

    setSkroutzOrderInfo(data?.[0] || null)
  }

  loadSkroutzOrderInfo()

  return () => {
    cancelled = true
  }
}, [activeTask?.id, activeTask?.is_skroutz])

const isAdminLogsUser = session?.user?.email?.toLowerCase() === ADMIN_LOGS_EMAIL

useEffect(() => {
  document.documentElement.style.setProperty('--ui-scale', isTauri() ? 1 : uiScale)
  localStorage.setItem('ui-scale', uiScale)
  if (isTauri()) {
    getCurrentWebview().setZoom(uiScale).catch((error) => {
      console.error('Αποτυχία αλλαγής zoom:', error)
    })
  }
}, [uiScale])

useEffect(() => {
  if (!isTauri()) return

  function handleCtrlWheel(event) {
    if (!event.ctrlKey || event.deltaY === 0) return
    event.preventDefault()
    const now = performance.now()
    if (now - lastWheelZoomAtRef.current < 80) return
    lastWheelZoomAtRef.current = now
    setUiScale((scale) => stepUiScale(scale, event.deltaY < 0 ? 1 : -1))
  }

  window.addEventListener('wheel', handleCtrlWheel, { passive: false, capture: true })
  return () => window.removeEventListener('wheel', handleCtrlWheel, true)
}, [])

useEffect(() => {
  setIsUserMenuOpen(false)
}, [session?.user?.email])

useEffect(() => {
  const timer = setTimeout(() => {
    setSplashReady(true)
  }, 800)

  return () => clearTimeout(timer)
}, [])

useEffect(() => {
  const handleClickOutside = (e) => {
    if (userMenuRef.current && !userMenuRef.current.contains(e.target)) {
      setIsUserMenuOpen(false)
    }
  }

  document.addEventListener('mousedown', handleClickOutside)

  return () => {
    document.removeEventListener('mousedown', handleClickOutside)
  }
}, [])

useEffect(() => {
  if (!isTauri()) return

  enable().catch((error) => {
    console.error('Autostart enable error:', error)
  })
}, [])

useEffect(() => {
  if (!isAdminLogsOpen || !isAdminLogsUser) {
    setAdminLogsLoading(false)
    setAdminLogsError('')
    setAdminLogsResults([])
    return
  }

  const searchTerm = adminLogsSearch.trim()

  if (searchTerm.length < 2) {
    setAdminLogsLoading(false)
    setAdminLogsError('')
    setAdminLogsResults([])
    return
  }

  let cancelled = false
  setAdminLogsLoading(true)
  setAdminLogsError('')

  const timeoutId = window.setTimeout(async () => {
  const { data, error } = await supabase.rpc('admin_search_activity_logs', {
  p_search_term: searchTerm,
  p_limit: 50,
  p_date_from: adminLogsDateFrom || null,
  p_date_to: adminLogsDateTo || null,
})

    if (cancelled) return

    if (error) {
      setAdminLogsError('Δεν μπόρεσα να φορτώσω τα logs.')
      setAdminLogsResults([])
    } else {
      setAdminLogsResults(data || [])
    }

    setAdminLogsLoading(false)
  }, 350)

  return () => {
    cancelled = true
    window.clearTimeout(timeoutId)
  }
}, [adminLogsSearch, adminLogsDateFrom, adminLogsDateTo, isAdminLogsOpen, isAdminLogsUser])

const downloadAdminLogsCsv = async (logsOverride = null, groupOverride = null) => {
  setAdminLogsDownloading(true)

  let logs = logsOverride

  if (!logs) {
    const { data, error } = await supabase.rpc('admin_search_activity_logs', {
      p_search_term: '',
      p_limit: 5000,
      p_date_from: adminLogsDateFrom || null,
      p_date_to: adminLogsDateTo || null,
    })

    if (error) {
      alert('Δεν μπόρεσα να ετοιμάσω το PDF.')
      setAdminLogsDownloading(false)
      return
    }

    logs = data || []
  }

  if (logs.length === 0) {
    alert('Δεν βρέθηκαν logs για export.')
    setAdminLogsDownloading(false)
    return
  }

  const escapeHtml = (value) => {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;')
  }

  const getTaskColor = (taskKey) => {
    let hash = 0

    for (let i = 0; i < taskKey.length; i += 1) {
      hash = taskKey.charCodeAt(i) + ((hash << 5) - hash)
    }

    const colors = [
      { bg: '#fff1f2', border: '#e11d48' },
      { bg: '#f0fdf4', border: '#16a34a' },
      { bg: '#f8fafc', border: '#475569' },
      { bg: '#fefce8', border: '#ca8a04' },
      { bg: '#eff6ff', border: '#2563eb' },
      { bg: '#faf5ff', border: '#9333ea' },
      { bg: '#ecfeff', border: '#0891b2' },
      { bg: '#fff7ed', border: '#ea580c' },
    ]

    return colors[Math.abs(hash) % colors.length]
  }

  const groupedLogs = logs.reduce((groups, log) => {
    const key = String(log.task_id || log.task_title || log.list_name || 'no-task')

    if (!groups[key]) {
      groups[key] = {
        key,
        task_id: log.task_id,
        task_title: log.task_title,
        list_name: log.list_name,
        logs: [],
      }
    }

    groups[key].logs.push(log)
    return groups
  }, {})

  const groupsHtml = Object.values(groupedLogs).map((group) => {
    const color = getTaskColor(group.key)

    const logsHtml = [...group.logs].reverse().map((log) => {
      return `
        <div class="log-row">
          <div class="log-top">
            <strong>${escapeHtml(log.created_at_greece)}</strong>
            <span class="badge">${escapeHtml(String(log.event_type || 'LOG').toUpperCase())}</span>
          </div>
          <div class="log-description">
            ${escapeHtml(log.description || log.event_type)}
          </div>
          <div class="log-meta">
            ${escapeHtml(log.actor_email || '-')}
          </div>
        </div>
      `
    }).join('')

    const createdLog = group.logs.find((log) => {
      const type = String(log.event_type || '').toLowerCase()
      return type.includes('create') || type.includes('add')
    })

    const createdAt = createdLog?.created_at_greece || group.logs[group.logs.length - 1]?.created_at_greece || '-'

    return `
      <section class="task-card" style="background:${color.bg}; border-left-color:${color.border};">
        <div class="task-header">
          <div>
            <div class="task-title">
              #${escapeHtml(group.task_id || '-')} · ${escapeHtml(group.task_title || 'Χωρίς τίτλο')}
            </div>
            <div class="task-subtitle">
              ${escapeHtml(createdAt)}
              ${group.list_name ? ` · Λίστα: ${escapeHtml(group.list_name)}` : ''}
            </div>
          </div>
          <div class="count">${group.logs.length}</div>
        </div>

        <div class="logs">
          ${logsHtml}
        </div>
      </section>
    `
  }).join('')

  const today = new Date().toLocaleDateString('el-GR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})
  const activeFilters = [
  adminLogsSearch.trim() ? `Αναζήτηση: ${adminLogsSearch.trim()}` : 'Αναζήτηση: Όλα',
  adminLogsDateFrom ? `Από: ${adminLogsDateFrom}` : 'Από: Όλες',
  adminLogsDateTo ? `Έως: ${adminLogsDateTo}` : 'Έως: Όλες',
].join(' · ')

  const html = `
    <!doctype html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>ΒΡΟΝΤΙΝΟΣ To Do Logs</title>
        <style>
          body {
            font-family: Arial, sans-serif;
            margin: 24px;
            color: #111827;
            background: #ffffff;
          }

          h1 {
            font-size: 20px;
            margin: 0 0 4px;
          }

.date {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 4px;
}

.filters {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  margin-bottom: 18px;
}

          .task-card {
            border: 1px solid #cbd5e1;
            border-left: 7px solid;
            border-radius: 14px;
            margin-bottom: 14px;
            overflow: hidden;
            break-inside: avoid;
          }

          .task-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 12px 14px;
            border-bottom: 1px solid rgba(15,23,42,.12);
          }

          .task-title {
            font-size: 15px;
            font-weight: 800;
          }

          .task-subtitle {
            margin-top: 4px;
            font-size: 12px;
            font-weight: 700;
            color: #334155;
          }

          .count {
            min-width: 28px;
            height: 28px;
            border-radius: 999px;
            border: 1px solid #cbd5e1;
            background: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 13px;
            font-weight: 800;
          }

          .log-row {
            padding: 10px 14px;
            border-top: 1px solid rgba(15,23,42,.08);
            background: rgba(255,255,255,.55);
          }

          .log-top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            font-size: 12px;
          }

          .badge {
            border-radius: 999px;
            padding: 3px 8px;
            background: #111827;
            color: #ffffff;
            font-size: 10px;
            font-weight: 800;
          }

          .log-description {
            margin-top: 6px;
            font-size: 13px;
            line-height: 1.35;
          }

          .log-meta {
            margin-top: 4px;
            font-size: 11px;
            color: #64748b;
          }

          @media print {
            body {
              margin: 14mm;
            }

            .task-card {
              page-break-inside: avoid;
            }
          }
        </style>
      </head>

 <body>
  <h1>${groupOverride ? `Task #${escapeHtml(groupOverride.task_id || '-')} Logs` : 'Admin Logs'}</h1>
  <div class="date">Export: ${escapeHtml(today)}</div>
  <div class="filters">${escapeHtml(activeFilters)}</div>
  ${groupsHtml}
</body>
</html>
`
const fileName = `activity-logs-${new Date().toISOString().slice(0, 10)}.html`

if (isDesktopApp()) {
  const filePath = await save({
    defaultPath: fileName,
    filters: [
      {
        name: 'HTML',
        extensions: ['html'],
      },
    ],
  })

  if (!filePath) {
    setAdminLogsDownloading(false)
    return
  }

try {
  await writeTextFile(filePath, html)
} catch (error) {
  console.error('Admin logs export error:', error)
  alert('Δεν μπόρεσα να αποθηκεύσω το αρχείο logs.')
  setAdminLogsDownloading(false)
  return
}

setAdminLogsDownloading(false)
return
}

const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
const url = URL.createObjectURL(blob)

const link = document.createElement('a')
link.href = url
link.download = fileName

document.body.appendChild(link)
link.click()
document.body.removeChild(link)

URL.revokeObjectURL(url)
setAdminLogsDownloading(false)
}

function getTaskScrollSnapshot(excludeTaskId = null) {
  if (isMobile) return null

  const root = mainRef.current
  if (!root) return null

  const scrollArea = root.querySelector('.main-scroll-area')
  if (!scrollArea) return null

  const rows = Array.from(root.querySelectorAll('[data-task-id]'))
  const scrollRect = scrollArea.getBoundingClientRect()
  const excluded = excludeTaskId == null ? null : String(excludeTaskId)

  const visibleRows = rows.filter((el) => {
    const id = String(el.dataset.taskId || '')
    if (excluded !== null && id === excluded) return false

    const rect = el.getBoundingClientRect()
    return rect.bottom > scrollRect.top + 8 && rect.top < scrollRect.bottom - 8
  })

  const anchorEl = visibleRows[0] || null

  if (!anchorEl) {
    return {
      scrollTop: scrollArea.scrollTop,
      anchorId: null,
      anchorOffset: 0,
    }
  }

  return {
    scrollTop: scrollArea.scrollTop,
    anchorId: String(anchorEl.dataset.taskId),
    anchorOffset: anchorEl.getBoundingClientRect().top - scrollRect.top,
  }
}

function restoreTaskScrollSnapshot(snapshot) {
  if (!snapshot || isMobile) return

  const root = mainRef.current
  if (!root) return

  const scrollArea = root.querySelector('.main-scroll-area')
  if (!scrollArea) return

  const apply = () => {
    if (snapshot.anchorId) {
      const rows = Array.from(root.querySelectorAll('[data-task-id]'))
      const anchorEl = rows.find(
        (el) => String(el.dataset.taskId) === String(snapshot.anchorId)
      )

      if (anchorEl) {
        const scrollRect = scrollArea.getBoundingClientRect()
        const nextOffset = anchorEl.getBoundingClientRect().top - scrollRect.top
        scrollArea.scrollTop += nextOffset - snapshot.anchorOffset
        return
      }
    }

    scrollArea.scrollTop = snapshot.scrollTop
  }

  requestAnimationFrame(() => {
    apply()

    requestAnimationFrame(() => {
      apply()
    })
  })
}

  const editingNoteIdRef = useRef(null)
  const activeTaskRef = useRef(null)
  const selectedListRef = useRef(null)
  const selectedListsRef = useRef([])
  const contextMenuRef = useRef(null)
  const latestTasksFetchIdRef = useRef(0)
  const tasksRealtimeTimerRef = useRef(null)
  const notesRealtimeTimerRef = useRef(null)
  const listsRealtimeTimerRef = useRef(null)
  const latestListsFetchIdRef = useRef(0)
  const latestAllTasksFetchIdRef = useRef(0)
  const bulkDeleteInProgressRef = useRef(false)
  const latestTaskNoteCountsFetchIdRef = useRef(0)
  const latestNotesFetchTokenRef = useRef(new Map())
  const activeNotesTaskIdRef = useRef(null)
  const taskChangesForAllFetchRef = useRef(null)
  const taskChangesForListFetchRef = useRef(null)
  const noteChangesForFetchRef = useRef(null)
  const pendingTaskMutationsRef = useRef(new Map())
  const pendingNoteMutationsRef = useRef(new Map())
  const suppressOwnTaskRealtimeUntilRef = useRef(0)
  const currentSortModeRef = useRef('created')
  const currentSortDirectionRef = useRef('asc')
  const skipNextMobileHistoryPushRef = useRef(false)
  const lastVisibilitySyncRef = useRef(0)

  const LAST_SELECTED_LIST_KEY = 'lastSelectedListId'
  const LAST_MOBILE_VIEW_KEY = 'lastMobileView'
  const INVITE_BATCH_PREFIX = '[[BATCH:'

  const currentSortMode =
    selectedList && listSortSettings[selectedList.id]?.mode
      ? listSortSettings[selectedList.id].mode
      : 'created'

  const currentSortDirection =
    selectedList && listSortSettings[selectedList.id]?.direction
      ? listSortSettings[selectedList.id].direction
      : 'asc'

  const dndSensors = useSensors(
  useSensor(MouseSensor, {
    activationConstraint: {
      distance: 6,
    },
  }),
  useSensor(TouchSensor, {
    activationConstraint: {
      delay: 390,
      tolerance: 16,
    },
  })
)

  const activeDraggedTask = useMemo(() => {
    const parsed = parseDndId(activeDragId)
    if (parsed.type !== 'task') return null
    const id = normalizeId(parsed.rawId)
    return (allTasks || []).find((task) => String(task.id) === String(id)) || null
  }, [activeDragId, allTasks])

  const activeDraggedList = useMemo(() => {
    const parsed = parseDndId(activeDragId)
    if (parsed.type !== 'list') return null
    const id = normalizeId(parsed.rawId)
    return (lists || []).find((list) => String(list.id) === String(id)) || null
  }, [activeDragId, lists])

  const hoveredTaskListId = useMemo(() => {
    if (!activeDraggedTask || !activeOverId) return null
    const overMeta = parseDndId(activeOverId)
    if (overMeta.type === 'task-list-target' || overMeta.type === 'list') {
      return normalizeId(overMeta.rawId)
    }
    return null
  }, [activeDraggedTask, activeOverId])

function collisionDetectionStrategy(args) {
  const activeMeta = parseDndId(args.active?.id)

  if (activeMeta.type === 'list') {
    const listOnlyContainers = args.droppableContainers.filter((container) => {
      return parseDndId(container.id).type === 'list'
    })

    const filteredArgs = {
      ...args,
      droppableContainers: listOnlyContainers,
    }

    const pointerCollisions = pointerWithin(filteredArgs)
    if (pointerCollisions.length > 0) {
      return pointerCollisions
    }

    return closestCenter(filteredArgs)
  }

  if (activeMeta.type === 'task' && isMobile) {
  const activeTaskId = normalizeId(activeMeta.rawId)
  const activeTask = tasks.find((task) => String(task.id) === String(activeTaskId))

  const taskOnlyContainers = args.droppableContainers.filter((container) => {
    const meta = parseDndId(container.id)
    if (meta.type !== 'task') return false

    const overTaskId = normalizeId(meta.rawId)
    const overTask = tasks.find((task) => String(task.id) === String(overTaskId))

    if (!activeTask || !overTask) return false

    return activeTask.completed === overTask.completed
  })

  if (taskOnlyContainers.length > 0) {
    return closestCenter({
      ...args,
      droppableContainers: taskOnlyContainers,
    })
  }
}

    if (activeMeta.type === 'task' && !isMobile) {
    const activeTaskId = normalizeId(activeMeta.rawId)
    const activeTask = tasks.find((task) => String(task.id) === String(activeTaskId))
    const pointerX = args.pointerCoordinates?.x ?? 0

    if (pointerX <= sidebarWidth + 6) {
      const listTargetContainers = args.droppableContainers.filter((container) => {
        const type = parseDndId(container.id).type
        return type === 'list' || type === 'task-list-target'
      })

      const filteredArgs = {
        ...args,
        droppableContainers: listTargetContainers,
      }

      const pointerCollisions = pointerWithin(filteredArgs)
      if (pointerCollisions.length > 0) {
        return pointerCollisions
      }

      return closestCenter(filteredArgs)
    }

    const taskOnlyContainers = args.droppableContainers.filter((container) => {
      const meta = parseDndId(container.id)
      if (meta.type !== 'task') return false

      const overTaskId = normalizeId(meta.rawId)
      const overTask = tasks.find((task) => String(task.id) === String(overTaskId))

      if (!activeTask || !overTask) return false

      return activeTask.completed === overTask.completed
    })

    if (taskOnlyContainers.length > 0) {
      return closestCenter({
        ...args,
        droppableContainers: taskOnlyContainers,
      })
    }
  }

  const pointerCollisions = pointerWithin(args)
  if (pointerCollisions.length > 0) {
    return pointerCollisions
  }

  return closestCenter(args)
}
  
function navigateMobile(nextView) {
  const order = {
    lists: 0,
    tasks: 1,
    details: 2,
    search: 3,
  }

  const current = order[mobileView] ?? 0
  const next = order[nextView] ?? 0

  setMobileDirection(next > current ? 'forward' : 'back')
  setMobileView(nextView)
}

  function handleGlobalDragStart(event) {
  setActiveDragId(String(event.active?.id || ''))
  setActiveOverId(null)
  mobileSelectionClearedDuringDragRef.current = false

  const activeMeta = parseDndId(event.active?.id)
  if (isMobile && activeMeta.type === 'task') {
    const taskId = normalizeId(activeMeta.rawId)
    setSelectedTasks([taskId])
    setSelectionAnchorId(taskId)
  }

  if (isMobile && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    navigator.vibrate(12)
  }
}

function handleGlobalDragOver(event) {
  const activeId = event.active?.id ? String(event.active.id) : ''
  const overId = event.over?.id ? String(event.over.id) : ''

  setActiveOverId(overId)

  if (!isMobile || !activeId || !overId) return
  if (mobileSelectionClearedDuringDragRef.current) return

  const activeMeta = parseDndId(activeId)
  const overMeta = parseDndId(overId)

  if (activeMeta.type !== 'task' || overMeta.type !== 'task') return

  const activeTaskId = normalizeId(activeMeta.rawId)
  const overTaskId = normalizeId(overMeta.rawId)

  if (overTaskId !== activeTaskId) {
    mobileSelectionClearedDuringDragRef.current = true
    setSelectedTasks([])
    setSelectionAnchorId(null)
  }
}

useEffect(() => {
  function handleResize() {
    setIsMobile(window.innerWidth <= MOBILE_BREAKPOINT)
    setIsTouchDevice(getIsTouchDevice())
  }

  handleResize()
  window.addEventListener('resize', handleResize)

  return () => {
    window.removeEventListener('resize', handleResize)
  }
}, [])



useEffect(() => {
  if (!isMobile) return

  if (mobileView === 'search') return

  if (loadingLists) return

  if (!selectedList && !(mobileView === 'details' && activeTask)) {
    setMobileDirection('back')
    setMobileView('lists')
    return
  }

  if (!activeTask && mobileView === 'details') {
    setMobileDirection('back')
    setMobileView(selectedList ? 'tasks' : 'search')
  }
}, [isMobile, selectedList, activeTask, mobileView, loadingLists])

useEffect(() => {
  if (!isMobile) return

  if (skipNextMobileHistoryPushRef.current) {
    skipNextMobileHistoryPushRef.current = false
    return
  }

  if (mobileView === 'lists') {
    window.history.replaceState({ mobileView: 'lists' }, '')
    return
  }

  window.history.pushState({ mobileView }, '')
}, [isMobile, mobileView])

useEffect(() => {
  if (!isMobile) return

  const onPopState = () => {
    skipNextMobileHistoryPushRef.current = true

    if (mobileView === 'details') {
  setSelectedTasks([])
  setSelectionAnchorId(null)

  if (openedTaskFromMobileSearchRef.current) {
    openedTaskFromMobileSearchRef.current = false
    navigateMobile('search')

    requestAnimationFrame(() => {
      const searchScrollArea = document.querySelector('.mobile-search-results')
      if (searchScrollArea) {
        searchScrollArea.scrollTop = mobileSearchScrollTopRef.current
      }
    })

    return
  }

  navigateMobile('tasks')
  return
}

    if (mobileView === 'search') {
      setSelectedList(null)
      setSelectedLists([])
      setListSelectionAnchorId(null)
      navigateMobile('lists')
      return
    }

    if (mobileView === 'tasks') {
      setSelectedList(null)
      setSelectedLists([])
      setListSelectionAnchorId(null)
      navigateMobile('lists')
    }
  }

  window.addEventListener('popstate', onPopState)

  return () => {
    window.removeEventListener('popstate', onPopState)
  }
}, [isMobile, mobileView])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('theme', theme)
  }, [theme])

  useEffect(() => {
    localStorage.setItem('sidebarWidth', String(sidebarWidth))
  }, [sidebarWidth])

  useEffect(() => {
    localStorage.setItem('detailsWidth', String(detailsWidth))
  }, [detailsWidth])

  useEffect(() => {
    editingNoteIdRef.current = editingNoteId
  }, [editingNoteId])

  useEffect(() => {
    activeTaskRef.current = activeTask
  }, [activeTask])

  useEffect(() => {
    selectedListRef.current = selectedList
  }, [selectedList])

  useEffect(() => {
    selectedListsRef.current = selectedLists
  }, [selectedLists])

  useEffect(() => {
  currentSortModeRef.current = currentSortMode
  }, [currentSortMode])

  useEffect(() => {
  currentSortDirectionRef.current = currentSortDirection
  }, [currentSortDirection])

  useEffect(() => {
  if (!session?.user?.id) return
  if (!selectedList?.id) {
    setTasks([])
    return
  }

  fetchTasks(selectedList.id, false, true)
}, [selectedList?.id, session?.user?.id])

  useEffect(() => {
    if (selectedList?.id) {
      localStorage.setItem(LAST_SELECTED_LIST_KEY, selectedList.id)
    }
  }, [selectedList])

useEffect(() => {
  if (!isMobile) return
  localStorage.setItem(LAST_MOBILE_VIEW_KEY, mobileView)
}, [isMobile, mobileView])

  useEffect(() => {
    localStorage.setItem('listSortSettings', JSON.stringify(listSortSettings))
  }, [listSortSettings])

  useEffect(() => {
    let mounted = true

    supabase.auth.getSession().then(({ data, error }) => {
      if (!mounted) return

      if (error) {
        console.error('Σφάλμα ανάκτησης session:', error)
        setAuthError('Δεν ήταν δυνατός ο έλεγχος σύνδεσης.')
        setSession(null)
      } else {
        setSession(data.session ?? null)
      }

      setAuthLoading(false)
    })

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, nextSession) => {
  if (event === 'PASSWORD_RECOVERY') {
    setAuthMode('update-password')
    setAuthPassword('')
    setAuthMessage('Βάλε νέο κωδικό για τον λογαριασμό σου.')
  }
  const nextUserId = nextSession?.user?.id ?? null

  setSession((prevSession) => {
    const prevUserId = prevSession?.user?.id ?? null

    if (event === 'TOKEN_REFRESHED' && prevUserId === nextUserId) {
      return prevSession
    }

    if (prevUserId && prevUserId === nextUserId) {
      return prevSession
    }

    return nextSession ?? null
  })

setAuthError('')

if (event !== 'PASSWORD_RECOVERY') {
  setAuthMessage('')
}

setAuthLoading(false)
})

    return () => {
      mounted = false
      subscription.unsubscribe()
    }
  }, [])

useEffect(() => {
  if (session || autoLoginTried) return
  if (authMode !== 'signin') return

  const remembered = localStorage.getItem('rememberLogin') === 'true'
  const email = localStorage.getItem('savedLoginEmail')
  const password = localStorage.getItem('savedLoginPassword')

  if (!remembered || !email || !password) {
    setAutoLoginTried(true)
    setAuthLoading(false)
    return
  }

  setAutoLoginTried(true)
  setAuthLoading(true)

  supabase.auth
    .signInWithPassword({ email, password })
    .catch((error) => {
      console.error('Auto login failed:', error)
      setAuthError('Η αυτόματη σύνδεση απέτυχε. Συνδέσου ξανά.')
    })
    .finally(() => {
      setAuthLoading(false)
    })
}, [session, autoLoginTried, authMode])

  useEffect(() => {
    let cancelled = false

    async function fetchLastEditorEmail() {
      if (!activeTask?.updated_by) {
        setLastEditorEmail('')
        return
      }

      const { data, error } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', activeTask.updated_by)
        .maybeSingle()

      if (cancelled) return

      if (error) {
        console.error('Σφάλμα φόρτωσης τελευταίου χρήστη αλλαγής:', error)
        setLastEditorEmail('')
        return
      }

      setLastEditorEmail(data?.email || '')
    }

    fetchLastEditorEmail()

    return () => {
      cancelled = true
    }
  }, [activeTask?.id, activeTask?.updated_by])

  useEffect(() => {
    function handleOnline() {
      setIsOffline(false)
      if (session?.user?.id) {
        setSyncStatus('syncing')
        const currentSelectedList = selectedListRef.current
        const currentActiveTask = activeTaskRef.current

        Promise.all([
          fetchLists(false),
          fetchAllTasks(false),
          fetchTaskNoteCounts(false),
          currentSelectedList?.id
            ? fetchTasks(currentSelectedList.id, false, false)
            : Promise.resolve([]),
          currentActiveTask?.id && editingNoteIdRef.current === null
            ? fetchNotes(currentActiveTask.id, false)
            : Promise.resolve(true),
        ]).then((results) => {
          if (results.every((result) => result !== null && result !== false)) markSynced()
        }).catch((error) => {
          console.error('Σφάλμα επανασύνδεσης:', error)
          setSyncStatus('error')
        })
      }
    }

function handleOffline() {
  setIsOffline(true)
  if (session?.user?.id) {
    setSyncStatus('offline')
  }
}

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [session])

  useEffect(() => {
    if (!session?.user?.id) {
      setLists([])
      setSelectedList(null)
      setSelectedLists([])
      setListSelectionAnchorId(null)
      setTasks([])
      setAllTasks([])
      setNoteCountsByTask({})
      setActiveTask(null)
      setTaskNotes([])
      setSelectedTasks([])
      setSelectionAnchorId(null)
      setNewListName('')
      setNewTaskTitle('')
      setNewNoteText('')
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
      setLastEditorEmail('')
      setPendingInvites([])
      setTrashOpen(false)
      setTrashList(null)
      setTrashRows([])
      setSyncStatus('connecting')
      setLastSyncAt(null)
      return
    }

    fetchLists()
    fetchAllTasks()
    fetchTaskNoteCounts()
    fetchPendingInvites()
 }, [session?.user?.id])

  useEffect(() => {
  setTasks((prev) => sortTasks(prev, currentSortMode, currentSortDirection))
}, [selectedList?.id, currentSortMode, currentSortDirection])

useEffect(() => {
  if (!session?.user?.id) return

  const userId = session.user.id
  const tabId = `${Date.now()}-${Math.random()}`
  const leaseKey = `live-sync-owner-${userId}`
  const leaseMs = 15000

  let channel = null
  let heartbeatTimer = null
  let checkTimer = null
  let disposed = false
  let hasSubscribed = false
  const startedAt = Date.now()
  let lastPassiveReconcileAt = startedAt
  let reconcilePromise = null
  const liveSyncBroadcast = typeof BroadcastChannel === 'function'
    ? new BroadcastChannel(`todo-live-sync-${userId}`)
    : null

  function readLease() {
    try {
      return JSON.parse(localStorage.getItem(leaseKey) || 'null')
    } catch {
      return null
    }
  }

  function writeLease() {
    localStorage.setItem(
      leaseKey,
      JSON.stringify({
        tabId,
        expiresAt: Date.now() + leaseMs,
      })
    )
  }

  function canOwnRealtime() {
    const lease = readLease()
    return !lease || lease.tabId === tabId || Number(lease.expiresAt) < Date.now()
  }

  function stopRealtime() {
    if (heartbeatTimer) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }

    if (channel) {
      const oldChannel = channel
      channel = null
      supabase.removeChannel(oldChannel)
    }
  }

  function reconcileAfterReconnect() {
    if (reconcilePromise) return reconcilePromise

    reconcilePromise = (async () => {
      const currentSelectedList = selectedListRef.current
      const currentActiveTask = activeTaskRef.current
      setSyncStatus('syncing')

      try {
        const results = await Promise.all([
          fetchLists(false),
          fetchAllTasks(false),
          fetchTaskNoteCounts(false),
          currentSelectedList?.id
            ? fetchTasks(currentSelectedList.id, false, false)
            : Promise.resolve([]),
          currentActiveTask?.id && editingNoteIdRef.current === null
            ? fetchNotes(currentActiveTask.id, false)
            : Promise.resolve(true),
        ])

        if (!disposed && results.every((result) => result !== null && result !== false)) {
          markSynced()
        }
      } catch (error) {
        if (disposed) return
        console.error('Realtime recovery failed:', error)
        setSyncStatus('error')
      }
    })().finally(() => {
      reconcilePromise = null
    })

    return reconcilePromise
  }

  async function handleTaskChange(payload) {
          const currentSelectedList = selectedListRef.current
          const currentActiveTask = activeTaskRef.current
          const isEditingNote = editingNoteIdRef.current !== null

          const changedByCurrentUser =
            payload?.new?.updated_by === userId ||
            payload?.old?.updated_by === userId

          const shouldIgnoreOwnReorderBurst =
            changedByCurrentUser &&
            Date.now() < suppressOwnTaskRealtimeUntilRef.current

          if (shouldIgnoreOwnReorderBurst) return

          const incomingTask = payload?.new || payload?.old

          if (
            incomingTask &&
            isOwnRecentTaskMutation(incomingTask.id, incomingTask.updated_at)
          ) {
            clearTaskMutation(incomingTask.id)
            return
          }

          if (payload?.eventType === 'DELETE') {
            scheduleRealtimeRefresh('tasks', async () => {
              await fetchAllTasks(false)

              if (currentSelectedList?.id) {
                await fetchTasks(currentSelectedList.id, false, false)
              }

              if (
                currentActiveTask?.id &&
                !isEditingNote &&
                String(payload?.old?.id || payload?.new?.id || '') === String(currentActiveTask.id)
              ) {
                setActiveTask(null)
                setTaskNotes([])
                setEditingTaskTitle(false)
                setEditingNoteId(null)
                setEditingNoteValue('')
              }
            }, 0)

            return
          }

          applyTaskRealtimePayload(payload)

          if (
            currentActiveTask?.id &&
            !isEditingNote &&
            (
              String(payload?.new?.id || '') === String(currentActiveTask.id) ||
              String(payload?.old?.id || '') === String(currentActiveTask.id)
            )
          ) {
            await fetchNotes(currentActiveTask.id, false)
          }
  }

  async function handleNoteChange(payload) {
          const currentActiveTask = activeTaskRef.current
          const isEditingNote = editingNoteIdRef.current !== null

          const incomingNote = payload.new || payload.old

          if (
            incomingNote &&
            isOwnRecentNoteMutation(incomingNote.id, incomingNote.updated_at)
          ) {
            clearNoteMutation(incomingNote.id)
            return
          }

          const eventType = payload.eventType
          const changedTaskId = payload.new?.task_id || payload.old?.task_id
          const pendingNotesFetch = noteChangesForFetchRef.current
          if (incomingNote && pendingNotesFetch?.taskKey === String(changedTaskId)) {
            pendingNotesFetch.changes.set(String(incomingNote.id), payload)
          }

          // With RLS, DELETE events can contain only the note's primary key.
          // Reconcile counts even when Supabase omits task_id from the payload.
          if (eventType === 'DELETE' || (eventType === 'INSERT' && changedTaskId)) {
            latestTaskNoteCountsFetchIdRef.current += 1
            scheduleRealtimeRefresh('notes', () => fetchTaskNoteCounts(false), 300)
          }

          if (eventType === 'INSERT' && changedTaskId) {
            setNoteCountsByTask((prev) => ({
              ...prev,
              [changedTaskId]: (prev[changedTaskId] || 0) + 1,
            }))
          }

if (eventType === 'DELETE' && changedTaskId) {
  setNoteCountsByTask((prev) => {
    const currentCount = prev[changedTaskId] || 0
    const nextCount = Math.max(0, currentCount - 1)

    if (nextCount === 0) {
      const next = { ...prev }
      delete next[changedTaskId]
      return next
    }

    return {
      ...prev,
      [changedTaskId]: nextCount,
    }
  })
}

          if (currentActiveTask?.id && String(currentActiveTask.id) === String(changedTaskId) && !isEditingNote) {
            applyNoteRealtimePayload(payload)
          }

          if (eventType === 'DELETE' && currentActiveTask?.id && !isEditingNote) {
            await fetchNotes(currentActiveTask.id, false)
          }
  }

  async function handleListChange() {
          scheduleRealtimeRefresh('lists', async () => {
            setSyncStatus('syncing')
            await fetchLists(false)
            setSyncStatus('synced')
          })
  }

  if (liveSyncBroadcast) {
    liveSyncBroadcast.onmessage = ({ data }) => {
      if (disposed || !data) return
      if (data.table === 'tasks') handleTaskChange(data.payload)
      if (data.table === 'task_notes') handleNoteChange(data.payload)
      if (data.table === 'lists') handleListChange()
      if (data.table === 'reconcile' && document.visibilityState === 'visible') {
        reconcileAfterReconnect()
      }
    }
  }

  function startRealtime() {
    if (disposed) return

    if (isOffline || document.visibilityState !== 'visible') {
      stopRealtime()
      return
    }

    if (!canOwnRealtime()) {
      stopRealtime()
      return
    }

    writeLease()

    if (!heartbeatTimer) {
      heartbeatTimer = window.setInterval(writeLease, 5000)
    }

    if (channel) return

    channel = supabase
      .channel(`live-sync-all-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'tasks' },
        (payload) => {
          liveSyncBroadcast?.postMessage({ table: 'tasks', payload })
          return handleTaskChange(payload)
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'task_notes' },
        (payload) => {
          liveSyncBroadcast?.postMessage({ table: 'task_notes', payload })
          return handleNoteChange(payload)
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'lists' },
        () => {
          liveSyncBroadcast?.postMessage({ table: 'lists' })
          return handleListChange()
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'list_invites' },
        async () => {
          await fetchPendingInvites()
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          const initialSubscription = !hasSubscribed && Date.now() - startedAt < 5000
          hasSubscribed = true
          if (initialSubscription) {
            markSynced()
          } else if (Date.now() - lastVisibilitySyncRef.current >= 5000) {
            reconcileAfterReconnect()
          }
          if (!initialSubscription) liveSyncBroadcast?.postMessage({ table: 'reconcile' })
          return
        }

        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setSyncStatus('error')
        }
      })
  }

  function recheckRealtime() {
    startRealtime()
    if (
      !liveSyncBroadcast && !channel && !isOffline &&
      document.visibilityState === 'visible' && !canOwnRealtime() &&
      Date.now() - lastPassiveReconcileAt >= 60000
    ) {
      lastPassiveReconcileAt = Date.now()
      reconcileAfterReconnect()
    }
  }

  startRealtime()

  checkTimer = window.setInterval(recheckRealtime, 5000)

  document.addEventListener('visibilitychange', recheckRealtime)
  window.addEventListener('storage', recheckRealtime)

  return () => {
    disposed = true
    liveSyncBroadcast?.close()

    document.removeEventListener('visibilitychange', recheckRealtime)
    window.removeEventListener('storage', recheckRealtime)

    if (checkTimer) {
      window.clearInterval(checkTimer)
      checkTimer = null
    }

    stopRealtime()

    const lease = readLease()
    if (lease?.tabId === tabId) {
      localStorage.removeItem(leaseKey)
    }
  }
}, [session?.user?.id, isOffline])

useEffect(() => {
  if (!isMobile) return
  if (!editingTaskTitle) return

  const el = document.querySelector('.mobile-task-title-editor')
  if (!el) return

  const resize = () => {
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  }

  // 🔥 το κρίσιμο timing
  setTimeout(resize, 0)
  setTimeout(resize, 50)
}, [editingTaskTitle])

useEffect(() => {
function handleVisibilityChange() {
      if (document.visibilityState === 'visible' && session?.user?.id) {
  const now = Date.now()

  if (now - lastVisibilitySyncRef.current < 60000) {
    return
  }

  lastVisibilitySyncRef.current = now
  setSyncStatus('syncing')

        const currentSelectedList = selectedListRef.current
        const currentActiveTask = activeTaskRef.current
        const isEditingNote = editingNoteIdRef.current !== null

        Promise.all([
  fetchLists(false),
  currentSelectedList?.id
    ? fetchTasks(currentSelectedList.id, false, false)
    : Promise.resolve(),
  fetchTaskNoteCounts(false),
  currentActiveTask?.id && !isEditingNote
    ? fetchNotes(currentActiveTask.id, false)
    : Promise.resolve(),
]).then((results) => {
  if (results.every((result) => result !== null && result !== false)) markSynced()
}).catch((error) => {
  console.error('Σφάλμα ανανέωσης μετά την επιστροφή:', error)
  setSyncStatus('error')
})
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [session])

  function markSaving() {
    setSyncStatus('saving')
  }

  function markSynced() {
    setSyncStatus('synced')
    setLastSyncAt(new Date())
  }

function markTaskMutation(taskId) {
  pendingTaskMutationsRef.current.set(String(taskId), Date.now())
}

function clearTaskMutation(taskId) {
  pendingTaskMutationsRef.current.delete(String(taskId))
}

function markNoteMutation(noteId) {
  pendingNoteMutationsRef.current.set(String(noteId), Date.now())
}

function clearNoteMutation(noteId) {
  pendingNoteMutationsRef.current.delete(String(noteId))
}

function isOwnRecentNoteMutation(noteId, updatedAt) {
  const key = String(noteId)
  const ts = pendingNoteMutationsRef.current.get(key)
  if (!ts) return false

  const age = Date.now() - ts

  if (age > 4000) {
    pendingNoteMutationsRef.current.delete(key)
    return false
  }

  if (!updatedAt) return true

  const incomingTime = new Date(updatedAt).getTime()
  if (Number.isNaN(incomingTime)) return true

  return Math.abs(incomingTime - ts) < 5000
}

function isOwnRecentTaskMutation(taskId, updatedAt) {
  const key = String(taskId)
  const ts = pendingTaskMutationsRef.current.get(key)
  if (!ts) return false

  const age = Date.now() - ts
  if (age > 4000) {
    pendingTaskMutationsRef.current.delete(key)
    return false
  }

  if (!updatedAt) return true

  const incomingTime = new Date(updatedAt).getTime()
  if (Number.isNaN(incomingTime)) return true

  return Math.abs(incomingTime - ts) < 5000
}

  function updateCurrentListSort(nextPartial) {
  if (!selectedList) return

  setListSortSettings((prev) => {
    const previous = prev[selectedList.id] || {
      mode: 'created',
      direction: 'asc',
    }

    const nextMode = nextPartial.mode || previous.mode

    let nextDirection = previous.direction || 'asc'

    if (isMobile && nextMode === 'manual') {
      nextDirection = 'asc'
    } else if (nextPartial.direction) {
      nextDirection = nextPartial.direction
    }

    return {
      ...prev,
      [selectedList.id]: {
        ...previous,
        ...nextPartial,
        mode: nextMode,
        direction: nextDirection,
      },
    }
  })
}

  function closeContextMenu() {
    setContextMenu(null)
    setMoveMenuOpen(false)
    setMultiMoveMenuOpen(false)
  }

  async function handleLeaveList(list) {
    if (!list?.id || !session?.user?.id || isOffline) return

    const confirmed = await confirmAction('Να αποχωρήσεις από αυτή τη λίστα;')
    if (!confirmed) return

    const { error } = await supabase
      .from('list_members')
      .delete()
      .eq('list_id', list.id)
      .eq('user_id', session.user.id)

    if (error) {
      console.error('Σφάλμα αποχώρησης από λίστα:', error)
      return
    }

    closeContextMenu()

    setLists((prev) => prev.filter((item) => item.id !== list.id))
    setSelectedLists((prev) => prev.filter((id) => id !== list.id))

    if (selectedListRef.current?.id === list.id) {
      localStorage.removeItem(LAST_SELECTED_LIST_KEY)
      setSelectedList(null)
      setSelectedLists([])
      setListSelectionAnchorId(null)
      setTasks([])
      setActiveTask(null)
      setTaskNotes([])
      setSelectedTasks([])
      setSelectionAnchorId(null)
    }

    fetchLists(false)
    fetchAllTasks(false)
    fetchTaskNoteCounts(false)
  }

  function clearEditingNoteIfStillSame(noteId, nextValue = '') {
    if (editingNoteIdRef.current === noteId) {
      setEditingNoteId(null)
      setEditingNoteValue(nextValue)
    }
  }

  function closeShareModal() {
    setShareModalList(null)
    setShareEmail('')
    setShareOwnerEmail('')
    setShareMembers([])
    setShareLoading(false)
    setShareSubmitting(false)
    setShareError('')
    setShareMessage('')
    setShareRemovingUserId(null)
  }
  function createInviteSnapshot(batchId, listName) {
    return `${INVITE_BATCH_PREFIX}${batchId}]]${listName}`
  }

  function parseInviteSnapshot(snapshot) {
    const value = String(snapshot || '')

    if (!value.startsWith(INVITE_BATCH_PREFIX)) {
      return { batchId: null, listName: value }
    }

    const closeIndex = value.indexOf(']]')
    if (closeIndex === -1) {
      return { batchId: null, listName: value }
    }

    return {
      batchId: value.slice(INVITE_BATCH_PREFIX.length, closeIndex),
      listName: value.slice(closeIndex + 2),
    }
  }

  const groupedPendingInvites = useMemo(() => {
    const grouped = new Map()

    for (const invite of pendingInvites) {
      const parsed = parseInviteSnapshot(invite.list_name_snapshot)
      const key = parsed.batchId || `single-${invite.id}`
      const existing = grouped.get(key)

      if (existing) {
        existing.invites.push(invite)
        existing.listNames.push(parsed.listName || `#${invite.list_id}`)
      } else {
        grouped.set(key, {
          key,
          invites: [invite],
          listNames: [parsed.listName || `#${invite.list_id}`],
        })
      }
    }

    return Array.from(grouped.values()).map((group) => ({
      ...group,
      listNames: [...new Set(group.listNames)],
    }))
  }, [pendingInvites])

  function getContextMenuPosition() {
    const menuWidth = 270
    const menuHeight = 220
    const padding = 8

    const x = Math.min(
      Math.max(contextMenu?.x || 0, padding),
      window.innerWidth - menuWidth - padding
    )

    const y = Math.min(
      Math.max(contextMenu?.y || 0, padding),
      window.innerHeight - menuHeight - padding
    )

    return {
      left: `${x}px`,
      top: `${y}px`,
    }
  }

  function getFullscreenSubmenuPosition() {
  const submenuWidth = Math.min(420, Math.floor(window.innerWidth * 0.55))
  const padding = 8
  const gap = -7

  const menuRect = contextMenuRef.current?.getBoundingClientRect()

  if (!menuRect) {
    return {
      left: `${padding}px`,
      top: `${padding}px`,
    }
  }

  const openRightLeft = menuRect.right + gap
  const openLeftLeft = menuRect.left - submenuWidth - gap

  const fitsRight = openRightLeft + submenuWidth <= window.innerWidth - padding

  return {
    left: `${fitsRight ? openRightLeft : Math.max(padding, openLeftLeft)}px`,
    top: `${padding}px`,
  }
}
 function sortTasks(taskArray, mode = currentSortMode, direction = currentSortDirection) {
  const factor = direction === 'desc' ? -1 : 1

  return [...taskArray].sort((a, b) => {
    if (a.completed !== b.completed) {
      return a.completed ? 1 : -1
    }

    if (mode === 'alpha') {
      return (
        (a.title || '').localeCompare(b.title || '', 'el', {
          sensitivity: 'base',
        }) * factor
      )
    }

    if (!a.completed && !b.completed) {
      const aStore = Boolean(a.is_store)
      const bStore = Boolean(b.is_store)
      const aSkroutz = Boolean(a.is_skroutz)
      const bSkroutz = Boolean(b.is_skroutz)
      const aWeighing = Boolean(a.needs_weighing)
      const bWeighing = Boolean(b.needs_weighing)

      if (aStore !== bStore) {
        return aStore ? -1 : 1
      }

      if (aSkroutz !== bSkroutz) {
        return aSkroutz ? -1 : 1
      }

      if (aWeighing !== bWeighing) {
        return aWeighing ? 1 : -1
      }
    }

    if (mode === 'created') {
      const aTime = new Date(a.created_at || 0).getTime()
      const bTime = new Date(b.created_at || 0).getTime()
      return (aTime - bTime) * factor
    }

    return (Number(a.position) || 0) - (Number(b.position) || 0)
  })
}

  function sortNotes(noteArray) {
  return [...noteArray].sort((a, b) => {
    return new Date(a.created_at) - new Date(b.created_at)
  })
}

  function formatDateTime(value) {
    if (!value) return '—'
    const d = new Date(value)
    return d.toLocaleString('el-GR')
  }

const syncText = useMemo(() => {
  if (isOffline || syncStatus === 'offline') return 'Δεν υπάρχει σύνδεση στο internet'
  if (syncStatus === 'saving') return 'Συγχρονίζεται...'
  if (syncStatus === 'syncing') return 'Ενημέρωση...'
  if (syncStatus === 'error') return 'Πρόβλημα συγχρονισμού'
  if (lastSyncAt) return `Συγχρονισμένο ${formatDateTime(lastSyncAt)}`
  return 'Σύνδεση...'
}, [syncStatus, lastSyncAt, isOffline])

  const incompleteCountByList = useMemo(() => {
    const counts = {}
    for (const task of allTasks) {
      if (!task.completed) {
        counts[task.list_id] = (counts[task.list_id] || 0) + 1
      }
    }
    return counts
  }, [allTasks])

  const completedCountByList = useMemo(() => {
    const counts = {}
    for (const task of allTasks) {
      if (task.completed) {
        counts[task.list_id] = (counts[task.list_id] || 0) + 1
      }
    }
    return counts
  }, [allTasks])

  const selectedListDetails = lists.find((list) => String(list.id) === String(selectedList?.id)) || selectedList
  const isSheetList = selectedListDetails?.view_mode === 'sheet'
  const sheetContacts = sheetContactState.ownerId === selectedList?.owner_user_id
    ? sheetContactState : { contact: [], completion: [] }

  const fetchSheetContacts = useCallback(async (ownerId) => {
    if (!ownerId) return groupSheetStaff([])
    const { data, error } = await supabase.from('sheet_contacts')
      .select('name, staff_role').eq('owner_user_id', ownerId).order('name')
    if (error) {
      console.error('Σφάλμα φόρτωσης ονομάτων:', error)
      setSyncStatus('error')
      return groupSheetStaff([])
    }
    const names = groupSheetStaff(data || [])
    setSheetContactState({ ownerId, ...names })
    return names
  }, [])

  useEffect(() => {
    if (session?.user?.id && isSheetList && selectedList?.owner_user_id) {
      void fetchSheetContacts(selectedList.owner_user_id)
    }
  }, [session?.user?.id, isSheetList, selectedList?.owner_user_id, fetchSheetContacts])

  async function handleCreateSheetContact(rawName, role = 'contact') {
    const name = normalizeSheetContactName(rawName)
    if (!name || name.length > 80) throw new Error('Συμπλήρωσε όνομα έως 80 χαρακτήρες.')
    if (!['contact', 'completion'].includes(role)) throw new Error('Μη έγκυρο τμήμα.')
    if (!selectedList?.owner_user_id || isOffline) throw new Error('Δεν υπάρχει σύνδεση για αποθήκευση.')
    const ownerId = selectedList.owner_user_id
    const { data, error } = await supabase.from('sheet_contacts')
      .insert({ owner_user_id: ownerId, name, staff_role: role }).select('name').single()
    if (error) {
      if (error.code === '23505') {
        const names = await fetchSheetContacts(ownerId)
        return names[role].find((option) => normalizeSheetContactName(option) === name) || name
      }
      console.error('Σφάλμα προσθήκης ονόματος:', error)
      throw new Error('Το όνομα δεν αποθηκεύτηκε. Δοκίμασε ξανά.')
    }
    setSheetContactState((prev) => ({
      ownerId,
      contact: prev.ownerId === ownerId ? prev.contact : [],
      completion: prev.ownerId === ownerId ? prev.completion : [],
      [role]: [...new Set([...(prev.ownerId === ownerId ? prev[role] : []), data.name])]
        .sort((a, b) => a.localeCompare(b, 'el')),
    }))
    return data.name
  }

  function sameListViewMode(sourceListId, targetListId) {
    const source = lists.find((list) => String(list.id) === String(sourceListId))
    const target = lists.find((list) => String(list.id) === String(targetListId))
    if (source?.sheet_role === 'completed' || target?.sheet_role === 'completed') {
      return String(sourceListId) === String(targetListId)
    }
    return (source?.view_mode || 'standard') === (target?.view_mode || 'standard')
  }

  const visibleTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase()

    if (!q) {
      return tasks.map((task) => ({
        ...task,
        list_name: selectedList?.name || '',
        notes_count: noteCountsByTask[task.id] || 0,
      }))
    }

    const listMap = new Map(lists.map((list) => [list.id, list.name]))

    return sortTasks(
      allTasks.filter((task) => [task.title, task.sheet_contact, task.sheet_completed_by, task.sheet_reason, task.sheet_action, task.sheet_observations]
        .some((value) => String(value || '').toLowerCase().includes(q))),
      'alpha',
      'asc'
    )
      .map((task) => ({
        ...task,
        list_name: listMap.get(task.list_id) || '',
        notes_count: noteCountsByTask[task.id] || 0,
      }))
  }, [
    tasks,
    allTasks,
    taskSearch,
    lists,
    selectedList,
    currentSortMode,
    currentSortDirection,
    noteCountsByTask,
  ])

  useEffect(() => {
    function handleWindowClick(event) {
  const rawTarget = event.target
  const target =
    rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget

  const clickedContext = target?.closest?.('.context-menu')
  if (!clickedContext) {
    closeContextMenu()
  }

  const clickedTaskActionsMenu = target?.closest?.('.task-actions-menu-wrap')
  if (!clickedTaskActionsMenu) {
    setIsTaskActionsMenuOpen(false)
  }

  const clickedTask = target?.closest?.('.task-item')
  const clickedList = target?.closest?.('.list-button')
  const clickedMain = target?.closest?.('.main')
  const clickedDetails = target?.closest?.('.details-panel')
  const clickedMainHeader = target?.closest?.('.main-header')
  const clickedAddTaskForm = target?.closest?.('.add-task-form')
  const clickedInput = Boolean(target?.closest?.('input, textarea, select, button'))

  if (!clickedTask && !clickedContext && !clickedList && !clickedInput && !clickedDetails) {
    setSelectedTasks([])
    setSelectionAnchorId(null)
    setSelectedLists([])
    setListSelectionAnchorId(null)
  }

  const clickedEmptyMainArea =
    clickedMain &&
    !clickedTask &&
    !clickedMainHeader &&
    !clickedAddTaskForm &&
    !clickedInput

  if (clickedEmptyMainArea) {
    setActiveTask(null)
    setTaskNotes([])
    setEditingTaskTitle(false)
    setEditingNoteId(null)
    setEditingNoteValue('')
  }
}

    function handleWindowKeyDown(event) {
      const tag = document.activeElement?.tagName?.toLowerCase()
      const isTyping =
        tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable

      const pressedSelectAll =
        (event.ctrlKey || event.metaKey) && event.code === 'KeyA'

      const mainHasFocus = document.activeElement === mainRef.current

      if (event.key === 'Escape') {
        if (trashOpen) {
          setTrashOpen(false)
          return
        }

        if (shareModalList) {
          closeShareModal()
          return
        }

        if (openNoteImageUrl) {
          setOpenNoteImageUrl('')
          return
        }

        if (activeTask) {
          setActiveTask(null)
          setTaskNotes([])
          setNotesLoading(false)
        }

        setSelectedTasks([])
        setSelectionAnchorId(null)
        setSelectedLists([])
        setListSelectionAnchorId(null)
        closeContextMenu()
        setEditingTaskTitle(false)
        setEditingNoteId(null)
        setEditingNoteValue('')
      }

      if (!isTyping && mainHasFocus && pressedSelectAll && visibleTasks.length > 0) {
        event.preventDefault()

        const incompleteIds = visibleTasks
          .filter((task) => !task.completed)
          .map((task) => task.id)

        const allIds = visibleTasks.map((task) => task.id)

        const alreadyOnlyIncompleteSelected =
          incompleteIds.length > 0 &&
          selectedTasks.length === incompleteIds.length &&
          incompleteIds.every((id) => selectedTaskIdSet.has(id))

        if (alreadyOnlyIncompleteSelected) {
          setSelectedTasks(allIds)
          setSelectionAnchorId(allIds[0] || null)

          const firstTask = visibleTasks[0]
          if (firstTask) {
            setActiveTask(firstTask)
            setEditingTaskValue(firstTask.title)
            fetchNotes(firstTask.id, false)
          }

          return
        }

        setSelectedTasks(incompleteIds)
        setSelectionAnchorId(incompleteIds[0] || null)

        const firstIncompleteTask = visibleTasks.find((task) => !task.completed)
        if (firstIncompleteTask) {
          setActiveTask(firstIncompleteTask)
          setEditingTaskValue(firstIncompleteTask.title)
          fetchNotes(firstIncompleteTask.id, false)
        }

        return
      }

      if (!isTyping && event.key === 'Delete' && selectedTasks.length > 0) {
        event.preventDefault()
        handleDeleteSelected()
        return
      }

      if (
        !isTyping &&
        event.shiftKey &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        visibleTasks.length > 0 &&
        activeTask
      ) {
        event.preventDefault()

        const currentIndex = visibleTasks.findIndex((t) => t.id === activeTask.id)
        if (currentIndex === -1) return

        const nextIndex =
          event.key === 'ArrowDown'
            ? Math.min(currentIndex + 1, visibleTasks.length - 1)
            : Math.max(currentIndex - 1, 0)

        if (nextIndex === currentIndex) return

        const nextTask = visibleTasks[nextIndex]
        const anchorId = selectionAnchorId ?? activeTask.id

        setActiveTask(nextTask)
        setEditingTaskValue(nextTask.title)
        fetchNotes(nextTask.id, false)

        const anchorIndex = visibleTasks.findIndex((t) => t.id === anchorId)
        if (anchorIndex === -1) return

        const start = Math.min(anchorIndex, nextIndex)
        const end = Math.max(anchorIndex, nextIndex)
        const rangeIds = visibleTasks.slice(start, end + 1).map((t) => t.id)

        setSelectedTasks(rangeIds)
        setSelectionAnchorId(anchorId)
      }
    }

    function handleMouseMove(event) {
      if (!appRef.current) return

      const rect = appRef.current.getBoundingClientRect()

      if (isResizingSidebar) {
        const next = Math.max(180, Math.min(420, event.clientX - rect.left))
        setSidebarWidth(next)
      }

      if (isResizingDetails) {
        const next = Math.max(260, Math.min(520, rect.right - event.clientX))
        setDetailsWidth(next)
      }
    }

    function handleMouseUp() {
      setIsResizingSidebar(false)
      setIsResizingDetails(false)
      setTaskDropListId(null)
    }

    window.addEventListener('click', handleWindowClick)
    window.addEventListener('keydown', handleWindowKeyDown)
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)

    return () => {
      window.removeEventListener('click', handleWindowClick)
      window.removeEventListener('keydown', handleWindowKeyDown)
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [
    activeTask,
    selectedTasks,
    selectionAnchorId,
    isResizingSidebar,
    isResizingDetails,
    visibleTasks,
    shareModalList,
    openNoteImageUrl,
    trashOpen,
  ])

  async function fetchLists(updateStatus = true) {
  if (!session?.user?.id) return

  const fetchId = ++latestListsFetchIdRef.current
  if (updateStatus) setLoadingLists(true)

  const { data, error } = await supabase
    .from('lists')
    .select('*')
    .order('position', { ascending: true })

  if (fetchId !== latestListsFetchIdRef.current) {
    if (updateStatus) setLoadingLists(false)
    return
  }

  if (error) {
    console.error('Σφάλμα φόρτωσης λιστών:', error)
    setSyncStatus('error')
    if (updateStatus) setLoadingLists(false)
    return false
  }

  const loadedLists = data || []
  setLists(loadedLists)

  setListSortSettings((prev) => {
    const next = { ...prev }
    for (const list of loadedLists) {
      if (!next[list.id]) {
        next[list.id] = { mode: 'created', direction: 'asc' }
      }
    }
    return next
  })

  if (loadedLists.length === 0) {
    localStorage.removeItem(LAST_SELECTED_LIST_KEY)
    setSelectedList(null)
    setSelectedLists([])
    setListSelectionAnchorId(null)
    setTasks([])
    setActiveTask(null)
    setTaskNotes([])
    if (updateStatus) setLoadingLists(false)
    if (updateStatus) markSynced()
    return loadedLists
  }

  const savedListId = localStorage.getItem(LAST_SELECTED_LIST_KEY)

  const stillExists = selectedListRef.current
    ? loadedLists.find((l) => String(l.id) === String(selectedListRef.current.id))
    : null

  if (stillExists) {
  setCurrentListRole(
    stillExists.owner_user_id === session?.user?.id ? 'owner' : 'editor'
  )

  if (updateStatus) {
    setSelectedList(stillExists)
  }
} else {
    const savedList = savedListId
      ? loadedLists.find((l) => String(l.id) === String(savedListId))
      : null

    const nextSelected = savedList || loadedLists[0]

    setCurrentListRole(
      nextSelected.owner_user_id === session?.user?.id ? 'owner' : 'editor'
    )
    setSelectedList(nextSelected)
    setSelectedLists([nextSelected.id])
    setListSelectionAnchorId(nextSelected.id)
  }

  if (updateStatus) {
    setLoadingLists(false)
    markSynced()
  } else {
    setLoadingLists(false)
  }
  return loadedLists
}

async function fetchTasksPage(buildQuery) {
  const PAGE_SIZE = 500
  let from = 0
  const rows = []
  const seenIds = new Set()

  while (true) {
    const { data, error } = await buildQuery()
      .range(from, from + PAGE_SIZE - 1)

    if (error) {
      return { data: rows, error }
    }

    const page = data || []

    for (const row of page) {
      const key = String(row.id)
      if (!seenIds.has(key)) {
        seenIds.add(key)
        rows.push(row)
      }
    }

    if (page.length < PAGE_SIZE) {
      break
    }

    from += PAGE_SIZE
  }

  return { data: rows, error: null }
}

  async function fetchAllTasks(updateStatus = true) {
  if (!session?.user?.id) return

  const fetchId = ++latestAllTasksFetchIdRef.current
  const liveChanges = new Map()
  taskChangesForAllFetchRef.current = liveChanges

  const { data, error } = await fetchTasksPage(() =>
  supabase
    .from('tasks')
    .select('*')
    .is('deleted_at', null)
    .order('list_id', { ascending: true })
    .order('position', { ascending: true })
    .order('id', { ascending: true })
)

  if (fetchId !== latestAllTasksFetchIdRef.current) {
    if (taskChangesForAllFetchRef.current === liveChanges) taskChangesForAllFetchRef.current = null
    return
  }

  if (taskChangesForAllFetchRef.current === liveChanges) taskChangesForAllFetchRef.current = null

  if (error) {
    console.error('Σφάλμα φόρτωσης όλων των εργασιών:', error)
    setSyncStatus('error')
    return null
  }

  const reconciledTasks = mergeTaskSnapshot(data || [], liveChanges)
  setAllTasks(reconciledTasks)
  if (liveChanges.size && (data || []).length >= 500) reconcileTaskSnapshotsAfterConcurrentChanges()
  if (updateStatus) markSynced()
  return reconciledTasks
}

  async function fetchTaskNoteCounts(updateStatus = true) {
  if (!session?.user?.id) return

  const fetchId = ++latestTaskNoteCountsFetchIdRef.current

  let { data, error } = await supabase.rpc('get_task_note_counts')

  const rpcMissing = error?.code === 'PGRST202'

  if (rpcMissing) {
    const fallbackResult = await supabase.from('task_notes').select('task_id')

    if (fallbackResult.error) {
      error = fallbackResult.error
      data = null
    } else {
      const fallbackCounts = {}

      for (const note of fallbackResult.data || []) {
        fallbackCounts[note.task_id] = (fallbackCounts[note.task_id] || 0) + 1
      }

      data = Object.entries(fallbackCounts).map(([taskId, noteCount]) => ({
        task_id: taskId,
        note_count: noteCount,
      }))
      error = null
    }
  }

  if (fetchId !== latestTaskNoteCountsFetchIdRef.current) {
    return
  }

  if (error) {
    console.error('Σφάλμα φόρτωσης μετρητών σημειώσεων:', error)
    setSyncStatus('error')
    return false
  }

  const counts = {}

  for (const row of data || []) {
    counts[row.task_id] = Number(row.note_count) || 0
  }

  setNoteCountsByTask(counts)
  if (updateStatus) markSynced()
  return true
}

  async function fetchTasks(listId, updateStatus = true, showLoading = updateStatus) {
  if (!session?.user?.id) return
  if (!listId) return

  const fetchId = ++latestTasksFetchIdRef.current
  const liveChanges = new Map()
  taskChangesForListFetchRef.current = liveChanges

  if (showLoading) setLoadingTasks(true)

const { data, error } = await fetchTasksPage(() =>
  supabase
    .from('tasks')
    .select('*')
    .is('deleted_at', null)
    .eq('list_id', listId)
    .order('position', { ascending: true })
    .order('id', { ascending: true })
)

  if (fetchId !== latestTasksFetchIdRef.current) {
    if (taskChangesForListFetchRef.current === liveChanges) taskChangesForListFetchRef.current = null
    return
  }

  if (taskChangesForListFetchRef.current === liveChanges) taskChangesForListFetchRef.current = null

  if (error) {
    console.error('Σφάλμα φόρτωσης εργασιών:', error)
    setTasks([])
    setSyncStatus('error')
    setLoadingTasks(false)
    return null
  }

  const loadedTasks = sortTasks(
  mergeTaskSnapshot(data || [], liveChanges, listId),
  currentSortModeRef.current,
  currentSortDirectionRef.current
  )
  setTasks(loadedTasks)
  if (liveChanges.size && (data || []).length >= 500) reconcileTaskSnapshotsAfterConcurrentChanges()

  const currentActiveTask = activeTaskRef.current

  if (currentActiveTask) {
    const refreshedActiveTask = loadedTasks.find((t) => t.id === currentActiveTask.id)
    if (refreshedActiveTask) {
      setActiveTask(refreshedActiveTask)
      if (!editingTaskTitle) {
        setEditingTaskValue(refreshedActiveTask.title)
      }
    } else {
      const globalActive = (allTasks || []).find((t) => t.id === currentActiveTask.id)
      if (!globalActive || globalActive.list_id !== listId) {
        setActiveTask(null)
        setTaskNotes([])
        setEditingTaskTitle(false)
        setEditingNoteId(null)
        setEditingNoteValue('')
      }
    }
  }

setLoadingTasks(false)

if (updateStatus) {
  markSynced()
}

return loadedTasks
}

async function fetchNotes(taskId, updateStatus = true, showLoading = false) {
  if (!session?.user?.id) return
  if (!taskId) return

  const taskKey = String(taskId)
  activeNotesTaskIdRef.current = taskKey
  if (showLoading) {
  setTaskNotes([])
  setNotesLoading(true)
  setNotesLoadError(false)
}

  const token = `${taskId}:${Date.now()}:${Math.random().toString(36).slice(2)}`
  latestNotesFetchTokenRef.current.set(taskKey, token)
  const liveChanges = new Map()
  noteChangesForFetchRef.current = { taskKey, changes: liveChanges }

  let { data, error } = await supabase
    .from('task_notes')
    .select('*')
    .eq('task_id', taskId)

  if (error && activeNotesTaskIdRef.current === taskKey && latestNotesFetchTokenRef.current.get(taskKey) === token) {
    ({ data, error } = await supabase.from('task_notes').select('*').eq('task_id', taskId))
  }

  if (activeNotesTaskIdRef.current !== taskKey) {
    return
  }

  if (latestNotesFetchTokenRef.current.get(taskKey) !== token) {
    return
  }

  if (noteChangesForFetchRef.current?.changes === liveChanges) noteChangesForFetchRef.current = null

  if (error) {
  console.error('Σφάλμα φόρτωσης σημειώσεων:', error)
  setNotesLoadError(true)
  setNotesLoading(false)
  setSyncStatus('error')
  return false
}

  const sorted = sortNotes(mergeNoteSnapshot(data || [], liveChanges))
  setNotesLoadError(false)

  if (editingNoteIdRef.current === null) {
    setTaskNotes(sorted)
  } else {
    setTaskNotes((prev) => {
      const editingId = editingNoteIdRef.current
      const existingEditingNote = prev.find((note) => note.id === editingId)

      return sorted.map((note) => {
        if (note.id === editingId && existingEditingNote) {
          return existingEditingNote
        }
        return note
      })
    })
  }
  setNotesLoading(false)
  if (updateStatus) markSynced()
  return true
}
  
  async function fetchPendingInvites() {
    if (!session?.user?.id || !session?.user?.email) {
      setPendingInvites([])
      return
    }

    setInvitesLoading(true)

    const email = String(session.user.email).trim().toLowerCase()

    const { data, error } = await supabase
      .from('list_invites')
      .select('id, list_id, invited_email, status, created_at, list_name_snapshot')
      .eq('invited_email', email)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })

    if (error) {
      console.error('Σφάλμα φόρτωσης invitations:', error)
      setPendingInvites([])
      setInvitesLoading(false)
      return
    }

    setPendingInvites(data || [])
    setInvitesLoading(false)
  }

function invalidateTaskViews() {
  latestTasksFetchIdRef.current += 1
  latestAllTasksFetchIdRef.current += 1
}

function invalidateNoteViews(taskId = null) {
  latestTaskNoteCountsFetchIdRef.current += 1

  if (taskId) {
    latestNotesFetchTokenRef.current.set(
      String(taskId),
      `invalidated:${Date.now()}`
    )
  }
}

function replaceTaskEverywhere(taskId, nextTask) {
  setTasks((prev) =>
    sortTasks(
      prev.map((task) => (task.id === taskId ? nextTask : task)),
      currentSortModeRef.current,
      currentSortDirectionRef.current
    )
  )

  setAllTasks((prev) =>
    prev.map((task) => (task.id === taskId ? nextTask : task))
  )

  setActiveTask((prev) => (prev?.id === taskId ? nextTask : prev))
}

function snapshotTaskEverywhere(taskId) {
  const fromTasks = tasks.find((t) => t.id === taskId)
  const fromAllTasks = allTasks.find((t) => t.id === taskId)
  const fromActive = activeTask?.id === taskId ? activeTask : null
  return fromTasks || fromAllTasks || fromActive || null
}

  async function handleAcceptInvite(inviteIdsOrId) {
    const inviteIds = Array.isArray(inviteIdsOrId) ? inviteIdsOrId : [inviteIdsOrId]
    const validInviteIds = inviteIds.filter(Boolean)

    if (validInviteIds.length === 0 || isOffline) return

    const loadingKey = validInviteIds.join(',')
    setInviteActionLoading(loadingKey)

    const results = await Promise.all(
      validInviteIds.map((inviteId) =>
        supabase.rpc('accept_list_invite', {
          invite_id: inviteId,
        })
      )
    )

    const failed = results.find((result) => result.error)

    if (failed?.error) {
      console.error('Σφάλμα αποδοχής invitation:', failed.error)
      alert('Δεν ήταν δυνατή η αποδοχή της πρόσκλησης.')
      setInviteActionLoading(null)
      return
    }

    await fetchPendingInvites()
    await fetchLists(false)
    setInviteActionLoading(null)
  }

  async function handleRejectInvite(inviteIdsOrId) {
    const inviteIds = Array.isArray(inviteIdsOrId) ? inviteIdsOrId : [inviteIdsOrId]
    const validInviteIds = inviteIds.filter(Boolean)

    if (validInviteIds.length === 0 || isOffline) return

    const confirmed = await confirmAction('Θέλεις να απορρίψεις αυτή την πρόσκληση;')
    if (!confirmed) return

    const loadingKey = validInviteIds.join(',')
    setInviteActionLoading(loadingKey)

    const results = await Promise.all(
      validInviteIds.map((inviteId) =>
        supabase.rpc('reject_list_invite', {
          invite_id: inviteId,
        })
      )
    )

    const failed = results.find((result) => result.error)

    if (failed?.error) {
      console.error('Σφάλμα απόρριψης invitation:', failed.error)
      alert('Δεν ήταν δυνατή η απόρριψη της πρόσκλησης.')
      setInviteActionLoading(null)
      return
    }

    await fetchPendingInvites()
    setInviteActionLoading(null)
  }

async function fetchShareDetails(list) {
    if (!list?.id) return

    setShareLoading(true)
    setShareError('')
    setShareMessage('')

    const ownerPromise = supabase
      .from('profiles')
      .select('email')
      .eq('id', list.owner_user_id)
      .maybeSingle()

    const membersPromise = supabase
      .from('list_members')
      .select('user_id, role, created_at')
      .eq('list_id', list.id)
      .order('created_at', { ascending: true })

    const [{ data: ownerProfile, error: ownerError }, { data: memberRows, error: membersError }] =
      await Promise.all([ownerPromise, membersPromise])

    if (ownerError) {
      console.error('Σφάλμα φόρτωσης owner profile:', ownerError)
    }

    if (membersError) {
      console.error('Σφάλμα φόρτωσης μελών λίστας:', membersError)
      setShareError('Δεν ήταν δυνατή η φόρτωση των κοινόχρηστων χρηστών.')
      setShareLoading(false)
      return
    }

    const uniqueUserIds = [...new Set((memberRows || []).map((row) => row.user_id))]

    let profilesMap = new Map()
    if (uniqueUserIds.length > 0) {
      const { data: profilesData, error: profilesError } = await supabase
        .from('profiles')
        .select('id, email')
        .in('id', uniqueUserIds)

      if (profilesError) {
        console.error('Σφάλμα φόρτωσης profiles μελών:', profilesError)
      } else {
        profilesMap = new Map((profilesData || []).map((profile) => [profile.id, profile.email]))
      }
    }

    const mappedMembers = (memberRows || [])
      .filter((row) => row.user_id !== list.owner_user_id)
      .map((row) => ({
        user_id: row.user_id,
        role: row.role,
        email: profilesMap.get(row.user_id) || 'Άγνωστο email',
      }))

    setShareOwnerEmail(ownerProfile?.email || 'Άγνωστο email')
    setShareMembers(mappedMembers)
    setShareLoading(false)
  }

  async function openShareModal(list) {
    if (!list?.id) return

    closeContextMenu()
    setShareModalList({ ...list, isMulti: false, ids: [list.id], displayNames: [list.name] })
    setShareEmail('')
    setShareOwnerEmail('')
    setShareMembers([])
    setShareLoading(false)
    setShareSubmitting(false)
    setShareError('')
    setShareMessage('')
    setShareRemovingUserId(null)
    await fetchShareDetails(list)
  }

  async function openMultiShareModal(targetLists) {
    const safeLists = (targetLists || []).filter(Boolean)
    if (safeLists.length === 0) return

    closeContextMenu()
    setShareModalList({
      id: `multi-${safeLists.map((list) => list.id).join('-')}`,
      isMulti: true,
      ids: safeLists.map((list) => list.id),
      displayNames: safeLists.map((list) => list.name),
      owner_user_id: session?.user?.id || null,
      name: safeLists.map((list) => list.name).join(', '),
    })
    setShareEmail('')
    setShareOwnerEmail(String(session?.user?.email || '').trim().toLowerCase())
    setShareMembers([])
    setShareLoading(false)
    setShareSubmitting(false)
    setShareError('')
    setShareMessage('')
    setShareRemovingUserId(null)
  }

  async function handleInviteToList(e) {
    e.preventDefault()

    if (!shareModalList || !session?.user?.id || isOffline) return

    const email = shareEmail.trim().toLowerCase()
    if (!email) {
      setShareError('Συμπλήρωσε email.')
      return
    }

    if (email === String(shareOwnerEmail || '').trim().toLowerCase()) {
      setShareError('Αυτό το email είναι ήδη ο ιδιοκτήτης της λίστας.')
      return
    }

    const alreadyShared = shareMembers.some(
      (member) => String(member.email || '').trim().toLowerCase() === email
    )

    if (alreadyShared) {
      setShareError('Ο χρήστης έχει ήδη πρόσβαση σε αυτή τη λίστα.')
      return
    }

    setShareSubmitting(true)
    setShareError('')
    setShareMessage('')

    const targetListIds = shareModalList.isMulti ? shareModalList.ids || [] : [shareModalList.id]
    const targetListNames = shareModalList.isMulti
      ? shareModalList.displayNames || []
      : [shareModalList.name]

    const batchId = shareModalList.isMulti
      ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : null

    const inviteRows = targetListIds.map((listId, index) => ({
      list_id: listId,
      invited_email: email,
      invited_by_user_id: session.user.id,
      status: 'pending',
      list_name_snapshot: shareModalList.isMulti
        ? createInviteSnapshot(batchId, targetListNames[index] || `#${listId}`)
        : targetListNames[index] || shareModalList.name,
    }))

    const { error: insertError } = await supabase
      .from('list_invites')
      .insert(inviteRows)

    if (insertError) {
      console.error('Σφάλμα δημιουργίας πρόσκλησης:', insertError)

      if (String(insertError.message || '').toLowerCase().includes('duplicate')) {
        setShareError('Υπάρχει ήδη εκκρεμές invite για μία ή περισσότερες από τις επιλεγμένες λίστες.')
      } else {
        setShareError('Δεν ήταν δυνατή η αποστολή της πρόσκλησης.')
      }

      setShareSubmitting(false)
      return
    }

    try {
      const { error: emailError } = await supabase.functions.invoke('send-list-invite-email', {
        body: {
          invitedEmail: email,
          inviterEmail: String(session.user.email || shareOwnerEmail || '').trim().toLowerCase(),
          ownerEmail: String(shareOwnerEmail || '').trim().toLowerCase(),
          listNames: targetListNames,
          appUrl: window.location.origin,
        },
      })

      if (emailError) {
        console.error('Σφάλμα αποστολής email invitation:', emailError)
        setShareEmail('')
        setShareMessage('Η πρόσκληση αποθηκεύτηκε, αλλά το email δεν στάλθηκε. Ο παραλήπτης μπορεί να τη δεχτεί ανοίγοντας την εφαρμογή.')
        setShareSubmitting(false)
        return
      }
    } catch (emailError) {
      console.error('Σφάλμα κλήσης function για email invitation:', emailError)
      setShareEmail('')
      setShareMessage('Η πρόσκληση αποθηκεύτηκε, αλλά το email δεν στάλθηκε. Ο παραλήπτης μπορεί να τη δεχτεί ανοίγοντας την εφαρμογή.')
      setShareSubmitting(false)
      return
    }

    setShareEmail('')
    setShareMessage('Η πρόσκληση στάλθηκε επιτυχώς και το email εστάλη.')
    setShareSubmitting(false)
  }

  async function handleRemoveSharedUser(member) {
    if (!shareModalList?.id || !member?.user_id || isOffline) return

    if (!(await confirmAction(`Να αφαιρεθεί ο χρήστης "${member.email}" από τη λίστα;`))) {
      return
    }

    setShareRemovingUserId(member.user_id)
    setShareError('')
    setShareMessage('')

    const { error } = await supabase
      .from('list_members')
      .delete()
      .eq('list_id', shareModalList.id)
      .eq('user_id', member.user_id)

    if (error) {
      console.error('Σφάλμα αφαίρεσης χρήστη από λίστα:', error)
      setShareError('Δεν ήταν δυνατή η αφαίρεση του χρήστη.')
      setShareRemovingUserId(null)
      return
    }

    setShareMembers((prev) => prev.filter((item) => item.user_id !== member.user_id))
    setShareMessage('Ο χρήστης αφαιρέθηκε από τη λίστα.')
    setShareRemovingUserId(null)
  }
function applyNoteRealtimePayload(payload) {
  const { eventType, new: newRow, old: oldRow } = payload

  const note = newRow || oldRow
  if (!note) return

  if (eventType === 'INSERT' || eventType === 'UPDATE') {
    setTaskNotes((prev) => {
      let exists = false

      const next = prev.map((n) => {
        if (n.id === note.id) {
          exists = true

          const incomingTs = new Date(note.updated_at || 0).getTime()
          const currentTs = new Date(n.updated_at || 0).getTime()

          if (incomingTs >= currentTs) {
            return note
          }

          return n
        }

        return n
      })

      if (!exists) {
        next.push(note)
      }

      return sortNotes(next)
    })
  }

  if (eventType === 'DELETE') {
    setTaskNotes((prev) => prev.filter((n) => n.id !== note.id))
  }
}

  function updateTaskEverywhere(taskId, patch) {
    setTasks((prev) =>
      sortTasks(
        prev.map((task) => (task.id === taskId ? { ...task, ...patch } : task)),
        currentSortMode,
        currentSortDirection
      )
    )

    setAllTasks((prev) =>
      prev.map((task) => (task.id === taskId ? { ...task, ...patch } : task))
    )

    setActiveTask((prev) => (prev?.id === taskId ? { ...prev, ...patch } : prev))
  }

function recordTaskChangeForPendingFetch(payload) {
  const task = payload.new || payload.old
  if (!task) return
  taskChangesForAllFetchRef.current?.set(String(task.id), payload)
  taskChangesForListFetchRef.current?.set(String(task.id), payload)
}

function applyTaskRealtimePayload(payload) {
  const { eventType, new: newRow, old: oldRow } = payload
  const task = newRow || oldRow
  if (!task) return

  const changedTaskId = task.id
  recordTaskChangeForPendingFetch(payload)
  const changedListId = newRow?.list_id ?? oldRow?.list_id
  const currentSelectedListId = selectedListRef.current?.id ?? null
  const activeEditingNoteId = editingNoteIdRef.current

  if (eventType === 'DELETE' || newRow?.deleted_at) {
    setTasks((prev) => prev.filter((t) => t.id !== changedTaskId))

    setAllTasks((prev) => prev.filter((t) => t.id !== changedTaskId))
    setActiveTask((prev) => (prev?.id === changedTaskId ? null : prev))

    if (activeTaskRef.current?.id === changedTaskId && !activeEditingNoteId) {
      setTaskNotes([])
    }

    return
  }

  setAllTasks((prev) => {
    const exists = prev.some((t) => t.id === changedTaskId)
    if (exists) {
      return prev.map((t) => {
if (t.id !== changedTaskId) return t
return { ...t, ...task }
      })
    }
    return [...prev, task]
  })

  if (String(currentSelectedListId) === String(changedListId)) {
    setTasks((prev) => {
      let found = false

      const next = prev.map((t) => {
        if (t.id !== changedTaskId) return t
        found = true

        return { ...t, ...task }
      })

      if (!found) {
        next.push(task)
      }

      return sortTasks(
        next,
        currentSortModeRef.current,
        currentSortDirectionRef.current
      )
    })
  } else {
    setTasks((prev) =>
      sortTasks(
        prev.filter((t) => t.id !== changedTaskId),
        currentSortModeRef.current,
        currentSortDirectionRef.current
      )
    )
  }

  setActiveTask((prev) => {
    if (!prev || prev.id !== changedTaskId) return prev
    return { ...prev, ...task }
  })
}

  function handleSelectList(list) {
    setCurrentListRole(list.owner_user_id === session?.user?.id ? 'owner' : 'editor')
    setSelectedList(list)
    setSelectedLists([list.id])
    setListSelectionAnchorId(list.id)
    setActiveTask(null)
    setTaskNotes([])
    setSelectedTasks([])
    setSelectionAnchorId(null)
    setTaskSearch('')
    setEditingTaskTitle(false)
    setEditingNoteId(null)
    setEditingNoteValue('')
    fetchTasks(list.id, false)
    closeContextMenu()
  }

  function handleListClick(list, event) {
    if (!list) return

    const isToggle = event.ctrlKey || event.metaKey
    const isRange = event.shiftKey

    if (isRange && lists.length > 0) {
      const anchorId = listSelectionAnchorId ?? selectedListRef.current?.id ?? list.id
      const anchorIndex = lists.findIndex((item) => item.id === anchorId)
      const clickedIndex = lists.findIndex((item) => item.id === list.id)

      if (anchorIndex !== -1 && clickedIndex !== -1) {
        const start = Math.min(anchorIndex, clickedIndex)
const end = Math.max(anchorIndex, clickedIndex)
const rangeIds = lists.slice(start, end + 1).map((item) => item.id)
const mergedIds = Array.from(
  new Set([...selectedListsRef.current, ...rangeIds])
)

setCurrentListRole(list.owner_user_id === session?.user?.id ? 'owner' : 'editor')
setSelectedList(list)
setSelectedLists(mergedIds)
setListSelectionAnchorId(anchorId)
        setActiveTask(null)
        setTaskNotes([])
        setSelectedTasks([])
        setSelectionAnchorId(null)
        setTaskSearch('')
        setEditingTaskTitle(false)
        setEditingNoteId(null)
        setEditingNoteValue('')
        fetchTasks(list.id, false)
        closeContextMenu()
        return
      }
    }

    if (isToggle) {
      const alreadySelected = selectedListsRef.current.includes(list.id)
      const nextIds = alreadySelected
        ? selectedListsRef.current.filter((id) => id !== list.id)
        : [...selectedListsRef.current, list.id]

      const finalIds = nextIds.length > 0 ? nextIds : [list.id]

      setCurrentListRole(list.owner_user_id === session?.user?.id ? 'owner' : 'editor')
      setSelectedList(list)
      setSelectedLists(finalIds)
      setListSelectionAnchorId(list.id)
      setActiveTask(null)
      setTaskNotes([])
      setSelectedTasks([])
      setSelectionAnchorId(null)
      setTaskSearch('')
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
      fetchTasks(list.id, false)
      closeContextMenu()
      return
    }

  handleSelectList(list)
if (isMobile) {
  navigateMobile('tasks')
}
  }


  async function handleSignIn(e) {
    e.preventDefault()
    setAuthError('')
    setAuthMessage('')

    const email = authEmail.trim()
    const password = authPassword

    if (!email || !password) {
      setAuthError('Συμπλήρωσε email και κωδικό.')
      return
    }

    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    })

    if (error) {
      setAuthError(error.message)
      return
    }

if (rememberLogin) {
  localStorage.setItem('rememberLogin', 'true')
  localStorage.setItem('savedLoginEmail', email)
  localStorage.setItem('savedLoginPassword', password)
} else {
  localStorage.removeItem('rememberLogin')
  localStorage.removeItem('savedLoginEmail')
  localStorage.removeItem('savedLoginPassword')
  setAuthEmail('')
  setAuthPassword('')
}
  }

  async function handleSignUp(e) {
    e.preventDefault()
    setAuthError('')
    setAuthMessage('')

    const email = authEmail.trim().toLowerCase()
    const password = authPassword

    if (!email || !password) {
      setAuthError('Συμπλήρωσε email και κωδικό.')
      return
    }

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
    })

    if (error) {
      setAuthError(error.message)
      return
    }

    if (data?.user?.id) {
      const { error: profileError } = await supabase
        .from('profiles')
        .upsert([{ id: data.user.id, email }], { onConflict: 'id' })

      if (profileError) {
        console.error('Σφάλμα δημιουργίας profile:', profileError)
      }
    }

    if (data?.user && !data.session) {
      setAuthMessage(
        'Ο λογαριασμός δημιουργήθηκε. Αν ζητείται επιβεβαίωση email, έλεγξε το inbox σου.'
      )
    } else {
      setAuthMessage('Ο λογαριασμός δημιουργήθηκε επιτυχώς.')
    }

    setAuthPassword('')
  }

async function handleForgotPassword(e) {
  e.preventDefault()
  setAuthError('')
  setAuthMessage('')

  const email = authEmail.trim().toLowerCase()

  if (!email) {
    setAuthError('Συμπλήρωσε το email σου.')
    return
  }

  setAuthResetLoading(true)

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin,
  })

  setAuthResetLoading(false)

  if (error) {
    setAuthError(error.message)
    return
  }

  setAuthMessage('Σου στείλαμε email για αλλαγή κωδικού.')
setResetCooldown(60)

const interval = setInterval(() => {
  setResetCooldown((prev) => {
    if (prev <= 1) {
      clearInterval(interval)
      return 0
    }
    return prev - 1
  })
}, 1000)
}

async function handleUpdatePassword(e) {
  e.preventDefault()
  setAuthError('')
  setAuthMessage('')

  const password = authPassword

  if (!password) {
    setAuthError('Συμπλήρωσε νέο κωδικό.')
    return
  }

  if (password.length < 6) {
    setAuthError('Ο κωδικός πρέπει να έχει τουλάχιστον 6 χαρακτήρες.')
    return
  }

  const { error } = await supabase.auth.updateUser({
    password,
  })

  if (error) {
    setAuthError(error.message)
    return
  }

  setAuthPassword('')
  setAuthMode('signin')
  setAuthMessage('Ο κωδικός άλλαξε επιτυχώς. Μπορείς να συνδεθείς.')
  await supabase.auth.signOut()
}

 async function handleSignOut() {
  setAutoLoginTried(true)

  await supabase.auth.signOut()
  setSession(null)

  if (localStorage.getItem('rememberLogin') === 'true') {
    setAuthEmail(localStorage.getItem('savedLoginEmail') || '')
    setAuthPassword(localStorage.getItem('savedLoginPassword') || '')
    setRememberLogin(true)
  } else {
    setAuthEmail('')
    setAuthPassword('')
    setRememberLogin(false)
  }

  setAuthError('')
  setAuthMessage('')
  closeShareModal()
}
  async function handleAddList(e) {
    e.preventDefault()

    const name = newListName.trim()
    if (!name || !session?.user?.id || isOffline) return

    markSaving()

    const nextPosition =
      lists.length > 0 ? Math.max(...lists.map((l) => l.position || 0)) + 1 : 1

    const { data, error } = await supabase
      .from('lists')
      .insert([
        {
          name,
          position: nextPosition,
          owner_user_id: session.user.id,
        },
      ])
      .select()
      .single()

    if (error) {
      console.error('Σφάλμα δημιουργίας λίστας:', error)
      setSyncStatus('error')
      return
    }

    const updatedLists = [...lists, data].sort(
      (a, b) => (a.position || 0) - (b.position || 0)
    )

    setLists(updatedLists)
    setListSortSettings((prev) => ({
      ...prev,
      [data.id]: { mode: 'created', direction: 'asc' },
    }))
    setNewListName('')
    setSelectedList(data)
    setTasks([])
    setActiveTask(null)
    setTaskNotes([])
    setEditingNoteId(null)
    setEditingNoteValue('')
    markSynced()
  }

  async function handleRenameList(list, nextName) {
    if (list?.owner_user_id !== session?.user?.id) return

    const name = nextName.trim()
    if (!name || !list || isOffline) return

    markSaving()

    const { error } = await supabase
      .from('lists')
      .update({ name })
      .eq('id', list.id)

    if (error) {
      console.error('Σφάλμα μετονομασίας λίστας:', error)
      setSyncStatus('error')
      return
    }

    setLists((prev) => prev.map((l) => (l.id === list.id ? { ...l, name } : l)))

    if (selectedList?.id === list.id) {
      setSelectedList((prev) => ({ ...prev, name }))
      setEditingListValue(name)
    }

    if (shareModalList?.id === list.id) {
      setShareModalList((prev) => (prev ? { ...prev, name } : prev))
    }

    markSynced()
  }

  async function handleRenameTask(task, nextTitle) {
  const title = nextTitle.trim()
  if (!title || !task || isOffline) return

  const now = new Date().toISOString()
  const oldTaskSnapshot = snapshotTaskEverywhere(task.id)
  if (!oldTaskSnapshot) return

  if (!canRenameTaskTitle(oldTaskSnapshot)) {
    setEditingTaskTitle(false)
    setEditingTaskValue(oldTaskSnapshot.title)
    return
  }

  invalidateTaskViews()
  markTaskMutation(task.id)

  const optimisticTask = {
    ...oldTaskSnapshot,
    title,
    updated_at: now,
    updated_by: session?.user?.id || null,
  }

  replaceTaskEverywhere(task.id, optimisticTask)
  markSaving()

  const { error } = await supabase
    .from('tasks')
    .update({
      title,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .eq('id', task.id)

  if (error) {
    console.error('Σφάλμα μετονομασίας εργασίας:', error)
    clearTaskMutation(task.id)
    replaceTaskEverywhere(task.id, oldTaskSnapshot)
    setSyncStatus('error')
    return
  }

  setEditingTaskValue(title)
  setEditingTaskTitle(false)
  closeContextMenu()
  markSynced()
}

function scheduleRealtimeRefresh(kind, runner, delay = 120) {
  let timerRef

  if (kind === 'tasks') {
    timerRef = tasksRealtimeTimerRef
  } else if (kind === 'notes') {
    timerRef = notesRealtimeTimerRef
  } else if (kind === 'lists') {
    timerRef = listsRealtimeTimerRef
  } else {
    timerRef = tasksRealtimeTimerRef
  }

  if (timerRef.current) {
    clearTimeout(timerRef.current)
  }

  timerRef.current = setTimeout(async () => {
    timerRef.current = null
    await runner()
  }, delay)
}

function reconcileTaskSnapshotsAfterConcurrentChanges() {
  if (bulkDeleteInProgressRef.current) return

  // Offset pagination can skip an unrelated row if a task is deleted between pages.
  scheduleRealtimeRefresh('tasks', async () => {
    if (bulkDeleteInProgressRef.current) return
    await fetchAllTasks(false)
    const listId = selectedListRef.current?.id
    if (listId) await fetchTasks(listId, false, false)
  }, 800)
}
  async function handleRenameNote(note, nextContent) {
  const content = nextContent.trim()
  const originalContent = String(note?.content || '').trim()

  if (!content || !note || isOffline) return
  if (content === originalContent) {
    closeContextMenu()
    return
  }

  const oldNotes = [...taskNotes]
  const now = new Date().toISOString()

  setTaskNotes((prev) =>
    sortNotes(prev.map((n) => (n.id === note.id ? { ...n, content } : n)))
  )

  if (activeTask?.id) {
    updateTaskEverywhere(activeTask.id, {
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
  }

  markNoteMutation(note.id)
  markSaving()

  const { error } = await supabase
    .from('task_notes')
    .update({ content, updated_by: session?.user?.id || null })
    .eq('id', note.id)

  if (error) {
    console.error('Σφάλμα μετονομασίας σημείωσης:', error)
    clearNoteMutation(note.id)
    setTaskNotes(oldNotes)
    setSyncStatus('error')
    return
  }

  if (activeTask?.id) {
    await supabase
      .from('tasks')
      .update({ updated_at: now, updated_by: session?.user?.id || null })
      .eq('id', activeTask.id)
  }

  closeContextMenu()
  markSynced()
}

  async function handleInlineRenameNote(noteId) {
  const originalNote = taskNotes.find((n) => n.id === noteId)
  if (!originalNote) {
    clearEditingNoteIfStillSame(noteId, '')
    return
  }

  const content = editingNoteValue.trim()
  const originalContent = String(originalNote.content || '').trim()

  if (!content && getNoteImagePaths(originalNote).length === 0) {
    const shouldDelete = await confirmAction('Να διαγραφεί η σημείωση;')

    if (shouldDelete) {
      await handleDeleteNote(noteId, true)
    } else {
      clearEditingNoteIfStillSame(noteId, originalNote.content || '')
    }
    return
  }

  if (content === originalContent) {
    clearEditingNoteIfStillSame(noteId, '')
    return
  }

  const oldNotes = [...taskNotes]
  const now = new Date().toISOString()

  setTaskNotes((prev) =>
    sortNotes(prev.map((n) => (n.id === noteId ? { ...n, content } : n)))
  )

  if (activeTask?.id) {
    updateTaskEverywhere(activeTask.id, {
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
  }

  markNoteMutation(noteId)
  markSaving()

  const { error } = await supabase
    .from('task_notes')
    .update({ content, updated_by: session?.user?.id || null })
    .eq('id', noteId)

  if (error) {
    console.error('Σφάλμα επεξεργασίας σημείωσης:', error)
    clearNoteMutation(noteId)
    setTaskNotes(oldNotes)
    setSyncStatus('error')
    return
  }

  if (activeTask?.id) {
    await supabase
      .from('tasks')
      .update({ updated_at: now, updated_by: session?.user?.id || null })
      .eq('id', activeTask.id)
  }

  clearEditingNoteIfStillSame(noteId, '')
  markSynced()
}

  async function handleDeleteList(list) {
    if (list?.owner_user_id !== session?.user?.id) return
    if (!list || isOffline) return
    if (!(await confirmAction(`Να διαγραφεί η λίστα "${list.name}";`))) return

markSaving()

const { data, error } = await supabase
  .from('lists')
  .delete()
  .eq('id', list.id)
  .eq('owner_user_id', session.user.id)
  .select('id, name')

if (error) {
  console.error('Σφάλμα διαγραφής λίστας:', error)
  setSyncStatus('error')
  return
}
requestNoteImageCleanup()

closeContextMenu()

const updatedLists = lists.filter((l) => l.id !== list.id)
setLists(updatedLists)
setSelectedLists((prev) => prev.filter((id) => id !== list.id))


    if (selectedList?.id === list.id) {
      localStorage.removeItem(LAST_SELECTED_LIST_KEY)

      if (updatedLists.length > 0) {
        const nextList = updatedLists[0]
        setSelectedList(nextList)
        setSelectedLists([nextList.id])
        setListSelectionAnchorId(nextList.id)
        setActiveTask(null)
        setTaskNotes([])
        setEditingNoteId(null)
        setEditingNoteValue('')
        fetchTasks(nextList.id, false)
      } else {
        setSelectedList(null)
        setSelectedLists([])
        setListSelectionAnchorId(null)
        setTasks([])
        setActiveTask(null)
        setTaskNotes([])
        setEditingNoteId(null)
        setEditingNoteValue('')
      }
    }

    if (shareModalList?.id === list.id) {
      closeShareModal()
    }

    markSynced()
  }

  async function handleLeaveSelectedLists(targetLists) {
    const safeLists = (targetLists || []).filter(Boolean)
    if (safeLists.length === 0 || !session?.user?.id || isOffline) return

    if (!(await confirmAction(`Να αποχωρήσεις από ${safeLists.length} επιλεγμένες λίστες;`))) return

    const idsToLeave = safeLists.map((list) => list.id)

    const { error } = await supabase
      .from('list_members')
      .delete()
      .eq('user_id', session.user.id)
      .in('list_id', idsToLeave)

    if (error) {
      console.error('Σφάλμα μαζικής αποχώρησης από λίστες:', error)
      return
    }

    closeContextMenu()

    const updatedLists = lists.filter((list) => !idsToLeave.includes(list.id))
    setLists(updatedLists)
    setSelectedLists([])
    setListSelectionAnchorId(null)

    if (selectedList?.id && idsToLeave.includes(selectedList.id)) {
      localStorage.removeItem(LAST_SELECTED_LIST_KEY)

      if (updatedLists.length > 0) {
        const nextList = updatedLists[0]
        setSelectedList(nextList)
        setSelectedLists([nextList.id])
        setListSelectionAnchorId(nextList.id)
        fetchTasks(nextList.id, false)
      } else {
        setSelectedList(null)
        setSelectedLists([])
        setListSelectionAnchorId(null)
        setTasks([])
        setActiveTask(null)
        setTaskNotes([])
        setEditingTaskTitle(false)
        setEditingNoteId(null)
        setEditingNoteValue('')
      }
    }

    fetchLists(false)
    fetchAllTasks(false)
    fetchTaskNoteCounts(false)
  }

  async function handleDeleteSelectedLists(targetLists) {
    const safeLists = (targetLists || []).filter(Boolean)
    if (safeLists.length === 0 || isOffline) return

    if (!(await confirmAction(`Να διαγραφούν ${safeLists.length} επιλεγμένες λίστες;`))) return

    const idsToDelete = safeLists.map((list) => list.id)

    markSaving()

    const { error } = await supabase.from('lists').delete().in('id', idsToDelete)

    if (error) {
      console.error('Σφάλμα μαζικής διαγραφής λιστών:', error)
      setSyncStatus('error')
      return
    }
    requestNoteImageCleanup()

    closeContextMenu()

    const updatedLists = lists.filter((list) => !idsToDelete.includes(list.id))
    setLists(updatedLists)
    setSelectedLists([])
    setListSelectionAnchorId(null)

    if (selectedList?.id && idsToDelete.includes(selectedList.id)) {
      localStorage.removeItem(LAST_SELECTED_LIST_KEY)

      if (updatedLists.length > 0) {
        const nextList = updatedLists[0]
        setSelectedList(nextList)
        setSelectedLists([nextList.id])
        setListSelectionAnchorId(nextList.id)
        fetchTasks(nextList.id, false)
      } else {
        setSelectedList(null)
        setSelectedLists([])
        setListSelectionAnchorId(null)
        setTasks([])
      }

      setActiveTask(null)
      setTaskNotes([])
      setEditingNoteId(null)
      setEditingNoteValue('')
    }

    if (shareModalList?.isMulti) {
      closeShareModal()
    }

    markSynced()
  }

  async function saveListPositions(updatedLists) {
    if (isOffline) return
    markSaving()

    const results = await Promise.all(
      updatedLists.map((list, index) =>
        supabase.from('lists').update({ position: index + 1 }).eq('id', list.id)
      )
    )

    const hasError = results.some((result) => result.error)
    if (hasError) {
      console.error('Σφάλμα αποθήκευσης σειράς λιστών:', results)
      setSyncStatus('error')
      fetchLists()
      return
    }

    markSynced()
  }

 async function saveTaskPositions(updatedTasks) {
  if (isOffline) return

  suppressOwnTaskRealtimeUntilRef.current = Date.now() + 1500
  markSaving()

  const now = new Date().toISOString()

  const results = await Promise.all(
    updatedTasks.map((task, index) =>
      supabase
        .from('tasks')
        .update({
          position: index + 1,
          updated_at: now,
          updated_by: session?.user?.id || null,
        })
        .eq('id', task.id)
    )
  )

  const hasError = results.some((result) => result.error)
  if (hasError) {
    suppressOwnTaskRealtimeUntilRef.current = 0
    console.error('Σφάλμα αποθήκευσης σειράς εργασιών:', results)
    setSyncStatus('error')
    fetchTasks(selectedList?.id, false)
    return
  }

  markSynced()
}

  function handleListDragStart(event, listId) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', `list:${listId}`)
    setDraggedListId(listId)
    setDraggedTaskId(null)
    setDraggedTaskIds([])
  }

  function handleTaskDragStart(event, taskId) {
  if (taskSearch.trim() || isOffline) return

  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', `task:${taskId}`)

  const dragIds =
    selectedTaskIdSet.has(taskId) && selectedTasks.length > 1
      ? [...selectedTasks]
      : [taskId]

  setDraggedTaskIds(dragIds)
  setDraggedTaskId(taskId)
  setDraggedListId(null)

  if (isMobile) {
    setSelectedTasks([taskId])
    setSelectionAnchorId(taskId)
  }
}

  function handleListDragOver(event, targetListId) {
    event.preventDefault()

    if (draggedTaskIds.length > 0) {
      const draggedItems = allTasks.filter((task) => draggedTaskIds.includes(task.id))
      const canDropHere = draggedItems.some((task) => task.list_id !== targetListId)

      setTaskDropListId(canDropHere ? targetListId : null)
      setDropIndicator(null)
      return
    }

    if (!draggedListId || draggedListId === targetListId) {
      setDropIndicator(null)
      return
    }

    const rect = event.currentTarget.getBoundingClientRect()
    const offsetY = event.clientY - rect.top
    const position = offsetY < rect.height / 2 ? 'top' : 'bottom'

    setDropIndicator({ targetListId, position })
  }
  
function handleTaskDragOver(event, targetTaskId) {
    if (currentSortMode !== 'manual') return
    if (!draggedTaskId || draggedTaskId === targetTaskId) return
    if (draggedTaskIds.length > 1) return

    event.preventDefault()

    const rect = event.currentTarget.getBoundingClientRect()
    const offsetY = event.clientY - rect.top
    const position = offsetY < rect.height / 2 ? 'top' : 'bottom'

    setTaskReorderIndicator({ targetTaskId, position })
  }

  async function handleTaskDrop(targetTaskId) {
    if (currentSortMode !== 'manual') {
      setTaskReorderIndicator(null)
      return
    }

    if (!draggedTaskId || draggedTaskId === targetTaskId || !taskReorderIndicator) {
      setTaskReorderIndicator(null)
      return
    }

    const currentTasks = [...tasks]
    const draggedIndex = currentTasks.findIndex((t) => t.id === draggedTaskId)
    const targetIndex = currentTasks.findIndex((t) => t.id === targetTaskId)

    if (draggedIndex === -1 || targetIndex === -1) {
      setTaskReorderIndicator(null)
      return
    }

    const [draggedItem] = currentTasks.splice(draggedIndex, 1)

    let insertIndex = targetIndex
    if (taskReorderIndicator.position === 'bottom') {
      insertIndex = targetIndex + 1
    }

    if (draggedIndex < insertIndex) {
      insertIndex -= 1
    }

    currentTasks.splice(insertIndex, 0, draggedItem)

    const reorderedTasks = currentTasks.map((task, index) => ({
      ...task,
      position: index + 1,
    }))

    setTasks(sortTasks(reorderedTasks, 'manual', currentSortDirection))
    setAllTasks((prev) =>
      prev.map((task) => {
        const updated = reorderedTasks.find((t) => t.id === task.id)
        return updated ? { ...task, position: updated.position } : task
      })
    )

        setDraggedTaskId(null)
    setDraggedTaskIds([])
    setTaskReorderIndicator(null)

    await saveTaskPositions(reorderedTasks)

    if (isMobile) {
      setSelectedTasks([])
      setSelectionAnchorId(null)
    }
  }

  async function handleListDrop(targetListId) {
    if (draggedTaskIds.length > 0) {
      await handleMoveDraggedTasksToList(draggedTaskIds, targetListId)
      setDraggedTaskId(null)
      setDraggedTaskIds([])
      setTaskDropListId(null)
      return
    }

    if (!draggedListId || draggedListId === targetListId || !dropIndicator) {
      setDraggedListId(null)
      setDropIndicator(null)
      return
    }

    const currentLists = [...lists]
    const draggedIndex = currentLists.findIndex((l) => l.id === draggedListId)
    const targetIndex = currentLists.findIndex((l) => l.id === targetListId)

    if (draggedIndex === -1 || targetIndex === -1) {
      setDraggedListId(null)
      setDropIndicator(null)
      return
    }

    const [draggedItem] = currentLists.splice(draggedIndex, 1)

    let insertIndex = targetIndex
    if (dropIndicator.position === 'bottom') {
      insertIndex = targetIndex + 1
    }

    if (draggedIndex < insertIndex) {
      insertIndex -= 1
    }

    currentLists.splice(insertIndex, 0, draggedItem)

    const reorderedLists = currentLists.map((list, index) => ({
      ...list,
      position: index + 1,
    }))

    setLists(reorderedLists)
    setDraggedListId(null)
    setDropIndicator(null)

    await saveListPositions(reorderedLists)
  }

  async function handleGlobalDragEnd(event) {
    mobileSelectionClearedDuringDragRef.current = false
    const { active, over } = event

    setActiveDragId(null)
    handleAnyDragEnd()

    if (!over || active.id === over.id) {
      return
    }

    const activeMeta = parseDndId(active.id)
    const overMeta = parseDndId(over.id)
    const activeId = normalizeId(activeMeta.rawId)
    const overId = normalizeId(overMeta.rawId)

    if (activeMeta.type === 'list' && overMeta.type === 'list') {
      const oldIndex = lists.findIndex((list) => String(list.id) === String(activeId))
      const newIndex = lists.findIndex((list) => String(list.id) === String(overId))

      if (oldIndex === -1 || newIndex === -1) return

      const reorderedLists = arrayMove(lists, oldIndex, newIndex).map((list, index) => ({
        ...list,
        position: index + 1,
      }))

      setLists(reorderedLists)
      await saveListPositions(reorderedLists)
      return
    }

    if (activeMeta.type !== 'task') {
      return
    }

    const dragTaskIds =
      selectedTaskIdSet.has(activeId) && selectedTasks.length > 1 ? [...selectedTasks] : [activeId]

    if (overMeta.type === 'list' || overMeta.type === 'task-list-target') {
      await handleMoveDraggedTasksToList(dragTaskIds, overId)
      return
    }

    if (overMeta.type !== 'task') {
      return
    }

    if (taskSearch.trim() || currentSortMode !== 'manual' || dragTaskIds.length > 1) {
      return
    }

    const oldIndex = tasks.findIndex((task) => String(task.id) === String(activeId))
const newIndex = tasks.findIndex((task) => String(task.id) === String(overId))

if (oldIndex === -1 || newIndex === -1) return

const activeTaskItem = tasks[oldIndex]
const overTaskItem = tasks[newIndex]

if (isMobile && activeTaskItem?.completed !== overTaskItem?.completed) {
  return
}

const reorderedTasks = arrayMove(tasks, oldIndex, newIndex).map((task, index) => ({
  ...task,
  position: index + 1,
}))

setTasks(sortTasks(reorderedTasks, 'manual', currentSortDirection))
setAllTasks((prev) =>
  prev.map((task) => {
    const updated = reorderedTasks.find((t) => String(t.id) === String(task.id))
    return updated ? { ...task, position: updated.position } : task
  })
)

await saveTaskPositions(reorderedTasks)
  }

  async function handleMoveTaskByDrag(taskId, targetListId) {
    if (isOffline) return

    const task = allTasks.find((t) => t.id === taskId)
    if (!task) return
    if (!sameListViewMode(task.list_id, targetListId)) return
    if (task.list_id === targetListId) return

    const now = new Date().toISOString()
    const oldTasks = [...tasks]
    const remainingTasks = tasks.filter((t) => t.id !== task.id)

    setTasks(sortTasks(remainingTasks, currentSortMode, currentSortDirection))
    setAllTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? {
              ...t,
              list_id: targetListId,
              updated_at: now,
              updated_by: session?.user?.id || null,
            }
          : t
      )
    )
    setSelectedTasks((prev) => prev.filter((id) => id !== task.id))

    if (activeTask?.id === task.id) {
      setActiveTask(null)
      setTaskNotes([])
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
    }

    markSaving()

    const { error } = await supabase
      .from('tasks')
      .update({
        list_id: targetListId,
        updated_at: now,
        updated_by: session?.user?.id || null,
      })
      .eq('id', task.id)

    if (error) {
      console.error('Σφάλμα μετακίνησης εργασίας με drag and drop:', error)
      setTasks(oldTasks)
      setSyncStatus('error')
      return
    }

  if (isMobile) {
    setSelectedTasks([])
    setSelectionAnchorId(null)
  }
    markSynced()
  }

  async function handleMoveDraggedTasksToList(taskIds, targetListId) {
    if (isOffline) return
    if (!taskIds.length) return

    const draggedItems = allTasks.filter((task) => taskIds.includes(task.id))
    if (draggedItems.some((task) => !sameListViewMode(task.list_id, targetListId))) return
    const canDropHere = draggedItems.some((task) => task.list_id !== targetListId)

    if (!canDropHere) return

    if (taskIds.length === 1) {
      await handleMoveTaskByDrag(taskIds[0], targetListId)
      return
    }

    const now = new Date().toISOString()
    const oldTasks = [...tasks]

    setTasks((prev) =>
      sortTasks(
        prev.filter((task) => !taskIds.includes(task.id)),
        currentSortMode,
        currentSortDirection
      )
    )

    setAllTasks((prev) =>
      prev.map((task) =>
        taskIds.includes(task.id)
          ? {
              ...task,
              list_id: targetListId,
              updated_at: now,
              updated_by: session?.user?.id || null,
            }
          : task
      )
    )

    if (activeTask?.id && taskIds.includes(activeTask.id)) {
      setActiveTask(null)
      setTaskNotes([])
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
    }

    setSelectedTasks([])
    setSelectionAnchorId(null)

    markSaving()

    const results = await Promise.all(
      taskIds.map((id) =>
        supabase
          .from('tasks')
          .update({
            list_id: targetListId,
            updated_at: now,
            updated_by: session?.user?.id || null,
          })
          .eq('id', id)
      )
    )

      const hasError = results.some((result) => result.error)
  if (hasError) {
    suppressOwnTaskRealtimeUntilRef.current = 0
    console.error('Σφάλμα αποθήκευσης σειράς εργασιών:', results)
    setSyncStatus('error')
    fetchTasks(selectedList?.id, false)
    return
  }

  if (isMobile) {
    setSelectedTasks([])
    setSelectionAnchorId(null)
  }

  markSynced()
}

  function handleAnyDragEnd() {
    mobileSelectionClearedDuringDragRef.current = false
    setActiveDragId(null)
    setActiveOverId(null)
    setDraggedListId(null)
    setDraggedTaskId(null)
    setDraggedTaskIds([])
    setDropIndicator(null)
    setTaskDropListId(null)
    setTaskReorderIndicator(null)
  }

  async function handleAddTask(e) {
    e.preventDefault()

    const title = newTaskTitle.trim()
    if (!title || !selectedList || isOffline) return

    markSaving()

    const nextPosition =
      tasks.length > 0 ? Math.max(...tasks.map((t) => t.position || 0)) + 1 : 1

    const tempTask = {
      id: `temp-${Date.now()}`,
      list_id: selectedList.id,
      title,
      completed: false,
      needs_weighing: false,
      is_store: false,
      is_skroutz: false,
      position: nextPosition,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      created_by: session?.user?.id || null,
      updated_by: session?.user?.id || null,
      timer_started_at: new Date().toISOString(),
      timer_elapsed_seconds: 0,
    }

    setTasks((prev) => sortTasks([...prev, tempTask], currentSortMode, currentSortDirection))
    setNewTaskTitle('')

    const { data, error } = await supabase
      .from('tasks')
      .insert([
  {
    list_id: selectedList.id,
    title,
    completed: false,
    needs_weighing: false,
    is_store: false,
    is_skroutz: false,
    position: nextPosition,
    updated_at: new Date().toISOString(),
    created_by: session?.user?.id || null,
    updated_by: session?.user?.id || null,

    timer_started_at: new Date().toISOString(),
    timer_elapsed_seconds: 0,
  },
])
      .select()
      .single()

    if (error) {
      console.error('Σφάλμα προσθήκης εργασίας:', error)
      setTasks((prev) => prev.filter((task) => task.id !== tempTask.id))
      setSyncStatus('error')
      return
    }

    recordTaskChangeForPendingFetch({ eventType: 'INSERT', new: data })
    setTasks((prev) =>
      sortTasks(
        upsertTaskRows(prev.filter((task) => task.id !== tempTask.id), [data]),
        currentSortMode,
        currentSortDirection
      )
    )
    setAllTasks((prev) => upsertTaskRows(prev, [data]))

    markSynced()
  }

  async function handleAddSheetRow(contact) {
    if (!selectedList || !isSheetList || selectedListDetails?.sheet_role === 'completed' || isOffline) return
    const sheetContact = String(contact || '').trim()
    if (!sheetContact) throw new Error('Επίλεξε πρώτα ποιος μίλησε.')
    markSaving()
    const now = new Date().toISOString()
    const { data, error } = await supabase.from('tasks').insert({
      list_id: selectedList.id,
      title: 'Νέα γραμμή',
      sheet_date: getLocalSheetDate(),
      sheet_contact: sheetContact,
      position: Math.max(0, ...tasks.map((task) => Number(task.position) || 0)) + 1,
      completed: false,
      created_by: session?.user?.id || null,
      updated_by: session?.user?.id || null,
      updated_at: now,
    }).select().single()
    if (error) {
      console.error('Σφάλμα προσθήκης γραμμής:', error)
      setSyncStatus('error')
      throw new Error('Η γραμμή δεν προστέθηκε. Δοκίμασε ξανά.')
    }
    recordTaskChangeForPendingFetch({ eventType: 'INSERT', new: data })
    setTasks((prev) => sortTasks(upsertTaskRows(prev, [data]), currentSortMode, currentSortDirection))
    setAllTasks((prev) => upsertTaskRows(prev, [data]))
    markSynced()
    return data.id
  }

  async function handleSaveSheetField(task, field, value) {
    if (isOffline || !sameListViewMode(task.list_id, selectedList?.id) || !isSheetList) return
    const allowed = ['sheet_date', 'sheet_customer_code', 'sheet_customer_name', 'sheet_contact', 'sheet_completed_by', 'sheet_reason', 'sheet_action', 'sheet_row_color']
    if (!allowed.includes(field)) return
    const oldTask = pendingSheetEditsRef.current.get(task.id) || snapshotTaskEverywhere(task.id)
    if (!oldTask) return
    const patch = { [field]: value, updated_at: new Date().toISOString(), updated_by: session?.user?.id || null }
    if (['sheet_customer_code', 'sheet_customer_name', 'sheet_reason'].includes(field)) {
      patch.title = buildSheetTitle({ ...oldTask, ...patch })
    }
    invalidateTaskViews()
    markTaskMutation(task.id)
    const nextTask = { ...oldTask, ...patch }
    pendingSheetEditsRef.current.set(task.id, nextTask)
    replaceTaskEverywhere(task.id, nextTask)
    markSaving()
    const previous = sheetSaveQueuesRef.current.get(task.id) || Promise.resolve()
    const operation = previous.then(async () => {
      const { error } = await supabase.from('tasks').update(patch).eq('id', task.id)
      if (error) throw error
    })
    sheetSaveQueuesRef.current.set(task.id, operation)
    try {
      await operation
      if (sheetSaveQueuesRef.current.get(task.id) === operation) {
        sheetSaveQueuesRef.current.delete(task.id)
        pendingSheetEditsRef.current.delete(task.id)
        markSynced()
      }
    } catch (error) {
      if (sheetSaveQueuesRef.current.get(task.id) !== operation) return
      sheetSaveQueuesRef.current.delete(task.id)
      pendingSheetEditsRef.current.delete(task.id)
      console.error('Σφάλμα αλλαγής πεδίου γραμμής:', error)
      clearTaskMutation(task.id)
      setSyncStatus('error')
      await fetchTasks(task.list_id, false, false)
      await fetchAllTasks(false)
      window.alert('Η αλλαγή δεν αποθηκεύτηκε. Δοκίμασε ξανά.')
    }
  }

  async function handleImportSheetRows(rows) {
    if (!selectedList || !isSheetList || selectedListDetails?.sheet_role === 'completed' || isOffline) throw new Error('Δεν είναι διαθέσιμη η εισαγωγή.')
    const listId = selectedList.id
    const known = new Set(tasks.map(getSheetRowKey))
    const freshRows = rows.filter((row) => {
      const key = getSheetRowKey(row)
      if (known.has(key)) return false
      known.add(key)
      return true
    })
    if (!freshRows.length) return
    const missingContacts = freshRows.filter((row) => !String(row.sheet_contact || '').trim()).length
    if (missingContacts) throw new Error(`Το Excel περιέχει ${missingContacts} γραμμές χωρίς «Ποιος μίλησε». Συμπλήρωσέ τες πριν την εισαγωγή.`)
    const nextPosition = Math.max(0, ...tasks.map((task) => Number(task.position) || 0)) + 1
    const now = new Date().toISOString()
    markSaving()
    let imported = 0
    try {
      for (let start = 0; start < freshRows.length; start += 100) {
        const batch = freshRows.slice(start, start + 100).map((row, index) => ({
          ...row,
          list_id: listId,
          title: buildSheetTitle(row),
          position: nextPosition + start + index,
          completed: false,
          created_by: session?.user?.id || null,
          updated_by: session?.user?.id || null,
          updated_at: now,
        }))
        const { data, error } = await supabase.from('tasks').insert(batch).select()
        if (error) throw error
        imported += data.length
        data.forEach((task) => recordTaskChangeForPendingFetch({ eventType: 'INSERT', new: task }))
        setTasks((prev) => sortTasks(upsertTaskRows(prev, data), currentSortMode, currentSortDirection))
        setAllTasks((prev) => upsertTaskRows(prev, data))
      }
      markSynced()
    } catch (error) {
      console.error('Σφάλμα εισαγωγής Excel:', error)
      setSyncStatus('error')
      await fetchTasks(listId, false, false)
      await fetchAllTasks(false)
      throw new Error(`Η εισαγωγή σταμάτησε μετά από ${imported} γραμμές. Έλεγξε τη λίστα και δοκίμασε ξανά.`)
    }
  }

  async function handleExportSheetWorkbook() {
    if (!selectedList || !isSheetList || isOffline) throw new Error('Η εξαγωγή χρειάζεται σύνδεση.')
    const exportLists = getSheetExportLists(lists, selectedList.owner_user_id)
    const pending = await Promise.allSettled([...sheetSaveQueuesRef.current.values()])
    if (pending.some((result) => result.status === 'rejected')) {
      throw new Error('Κάποια αλλαγή δεν αποθηκεύτηκε. Δοκίμασε ξανά μετά τον συγχρονισμό.')
    }

    const listIds = exportLists.map((list) => list.id)
    const rows = []
    let lastId = 0
    while (true) {
      const { data, error } = await supabase.from('tasks')
        .select('id,list_id,sheet_origin_list_id,created_at,sheet_date,sheet_customer_code,sheet_customer_name,sheet_contact,sheet_reason,sheet_action,sheet_completed_by,sheet_row_color,completed')
        .in('list_id', listIds).gt('id', lastId).order('id').limit(500)
      if (error) {
        console.error('Σφάλμα ανάγνωσης λιστών Excel:', error)
        throw new Error('Δεν διαβάστηκαν όλες οι γραμμές. Δοκίμασε ξανά.')
      }
      rows.push(...(data || []))
      if (!data?.length || data.length < 500) break
      lastId = data[data.length - 1].id
    }

    const notes = []
    for (let start = 0; start < rows.length; start += 100) {
      const taskIds = rows.slice(start, start + 100).map((task) => task.id)
      let lastNoteId = 0
      while (true) {
        const { data, error } = await supabase.from('task_notes')
          .select('id,task_id,content,image_path,image_paths')
          .in('task_id', taskIds).gt('id', lastNoteId).order('id').limit(500)
        if (error) {
          console.error('Σφάλμα ανάγνωσης σημειώσεων Excel:', error)
          throw new Error('Δεν διαβάστηκαν όλες οι σημειώσεις. Δοκίμασε ξανά.')
        }
        notes.push(...(data || []))
        if (!data?.length || data.length < 500) break
        lastNoteId = data[data.length - 1].id
      }
    }

    const workbook = await buildSheetExportWorkbook(exportLists, rows, notes)
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const fileName = `epistrofes-${getLocalSheetDate()}.xlsx`
    if (isDesktopApp()) {
      const filePath = await save({ defaultPath: fileName,
        filters: [{ name: 'Excel', extensions: ['xlsx'] }] })
      if (filePath) await writeFile(filePath, bytes)
      return
    }
    const url = URL.createObjectURL(new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }))
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  async function handleTaskPaste(event) {
    if (!selectedList || isOffline) return

    const pastedText = event.clipboardData.getData('text')
    const lines = pastedText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')

    if (lines.length <= 1) return

    event.preventDefault()
markSaving()
setBulkProgress({
  action: 'Προσθήκη',
  total: lines.length,
})

    const maxPosition =
      tasks.length > 0 ? Math.max(...tasks.map((t) => t.position || 0)) : 0

    const now = new Date().toISOString()

    const tempTasks = lines.map((title, index) => ({
      id: `temp-${Date.now()}-${index}`,
      list_id: selectedList.id,
      title,
      completed: false,
      needs_weighing: false,
      is_store: false,
      is_skroutz: false,
      position: maxPosition + index + 1,
      updated_at: now,
      created_at: now,
      created_by: session?.user?.id || null,
      updated_by: session?.user?.id || null,
    }))

    setTasks((prev) =>
      sortTasks([...prev, ...tempTasks], currentSortMode, currentSortDirection)
    )
    setNewTaskTitle('')

    const insertTasks = lines.map((title, index) => ({
      list_id: selectedList.id,
      title,
      completed: false,
      needs_weighing: false,
      is_store: false,
      is_skroutz: false,
      position: maxPosition + index + 1,
      updated_at: now,
      created_by: session?.user?.id || null,
      updated_by: session?.user?.id || null,
    }))

    const { data, error } = await supabase
  .from('tasks')
  .insert(insertTasks)
  .select()

if (error) {
  console.error('Σφάλμα μαζικής επικόλλησης εργασιών:', error)

  setTasks((prev) =>
    prev.filter((task) => !tempTasks.some((temp) => temp.id === task.id))
  )

  setBulkProgress(null)
  setSyncStatus('error')
  return
}

const insertedTasks = data || []
for (const task of insertedTasks) {
  recordTaskChangeForPendingFetch({ eventType: 'INSERT', new: task })
}
const tempTaskIds = new Set(tempTasks.map((task) => String(task.id)))

setTasks((prev) => {
  const withoutTemps = prev.filter(
    (task) => !tempTaskIds.has(String(task.id))
  )

  return sortTasks(
    upsertTaskRows(withoutTemps, insertedTasks),
    currentSortMode,
    currentSortDirection
  )
})

setAllTasks((prev) => {
  const withoutTemps = prev.filter(
    (task) => !tempTaskIds.has(String(task.id))
  )

  return upsertTaskRows(withoutTemps, insertedTasks)
})

setBulkProgress(null)
markSynced()
  }

  function handleTaskLongPress(task) {
  if (!isMobile) return

  setActiveTask(task)
  setEditingTaskValue(task.title)
  setEditingNoteId(null)
  setEditingNoteValue('')
  setTaskNotes([])
  fetchNotes(task.id, false, true)

  setSelectedTasks((prev) =>
    prev.includes(task.id) ? prev : [...prev, task.id]
  )
  setSelectionAnchorId(task.id)
}

    function handleTaskClick(task, event) {
    setActiveTask(task)
    setEditingTaskValue(task.title)
    setEditingNoteId(null)
    setEditingNoteValue('')
    setTaskNotes([])
    fetchNotes(task.id, false, true)

    const taskId = task.id

const isSearchClick = Boolean(taskSearch.trim())

if (isSearchClick) {
  setSelectedTasks([taskId])
  setSelectionAnchorId(taskId)

  if (isMobile) {
    openedTaskFromMobileSearchRef.current = true

    const searchScrollArea = document.querySelector('.mobile-search-results')
    mobileSearchScrollTopRef.current = searchScrollArea?.scrollTop || 0

    navigateMobile('details')
  }

  return
}

    if (event.shiftKey && selectionAnchorId !== null) {
      const currentIndex = visibleTasks.findIndex((t) => t.id === taskId)
      const anchorIndex = visibleTasks.findIndex((t) => t.id === selectionAnchorId)

      if (currentIndex !== -1 && anchorIndex !== -1) {
        const start = Math.min(currentIndex, anchorIndex)
        const end = Math.max(currentIndex, anchorIndex)
        const rangeIds = visibleTasks.slice(start, end + 1).map((t) => t.id)
        const mergedIds = Array.from(new Set([...selectedTasks, ...rangeIds]))
        setSelectedTasks(mergedIds)
        return
      }
    }

    if (event.ctrlKey || event.metaKey) {
      setSelectedTasks((prev) =>
        prev.includes(taskId)
          ? prev.filter((id) => id !== taskId)
          : [...prev, taskId]
      )
      setSelectionAnchorId(taskId)
      return
    }

        if (isMobile && selectedTasks.length > 0) {
      setSelectedTasks((prev) => {
        if (prev.includes(taskId)) {
          const nextSelected = prev.filter((id) => id !== taskId)

          if (activeTask?.id === taskId) {
            if (nextSelected.length > 0) {
              const nextActiveTask =
                visibleTasks.find((t) => t.id === nextSelected[nextSelected.length - 1]) || null
              setActiveTask(nextActiveTask)
              if (nextActiveTask) {
                setEditingTaskValue(nextActiveTask.title)
                fetchNotes(nextActiveTask.id, false)
              }
            } else {
              setActiveTask(null)
              setTaskNotes([])
              setEditingTaskValue('')
              setEditingTaskTitle(false)
              setEditingNoteId(null)
              setEditingNoteValue('')
            }
          }

          return nextSelected
        }

        return [...prev, taskId]
      })

      setSelectionAnchorId(taskId)
      return
    }

    setSelectedTasks([taskId])
    setSelectionAnchorId(taskId)

    if (isMobile) {
      navigateMobile('details')
    }
  }

function playTaskCompleteSound() {
  try {
    const audio = new Audio(taskCompleteSoundFile)
    audio.volume = 0.6
    audio.currentTime = 0
    void audio.play()
  } catch (error) {
    console.warn('Δεν μπόρεσε να παίξει ο ήχος ολοκλήρωσης:', error)
  }
}

async function handleToggleCompleted(task) {
  if (isOffline || !task) return

  const oldTaskSnapshot = snapshotTaskEverywhere(task.id)
  if (!oldTaskSnapshot) return

  const scrollSnapshot = getTaskScrollSnapshot(task.id)
  const newCompleted = !oldTaskSnapshot.completed
  const sheetList = lists.find((list) => String(list.id) === String(oldTaskSnapshot.list_id))
  const sheetRoute = getSheetCompletionRoute(oldTaskSnapshot, lists)
  if (!sheetRoute && sheetList?.sheet_role === 'completed') {
    window.alert('Δεν βρέθηκε η αρχική λίστα αυτής της γραμμής. Ανανεώστε τις λίστες και δοκιμάστε ξανά.')
    return
  }
  if (!sheetRoute && RETURN_SHEET_ROLES.includes(sheetList?.sheet_role) && newCompleted) {
    window.alert('Η λίστα ολοκληρωμένων δεν είναι διαθέσιμη. Ανανεώστε τις λίστες και δοκιμάστε ξανά.')
    return
  }
  if (sheetRoute && newCompleted) {
    const missing = getMissingCompletionStaff(oldTaskSnapshot)
    if (missing.length) {
      window.alert(`Για να ολοκληρωθεί η επιστροφή, συμπλήρωσε: ${missing.join(' και ')}.`)
      return
    }
  }

  if (newCompleted) {
    playTaskCompleteSound?.()
    if (navigator.vibrate) navigator.vibrate(10)
  }

  const now = new Date().toISOString()
  const currentElapsedSeconds = getTaskTimerSeconds(oldTaskSnapshot)
  const nextTimerStartedAt = newCompleted ? null : now

  if (sheetRoute) {
    const targetPosition = Math.max(0, ...allTasks
      .filter((item) => String(item.list_id) === String(sheetRoute.targetListId))
      .map((item) => Number(item.position) || 0)) + 1
    const movedTask = {
      ...oldTaskSnapshot,
      list_id: sheetRoute.targetListId,
      sheet_origin_list_id: sheetRoute.originListId,
      position: targetPosition,
      completed: sheetRoute.completed,
      timer_elapsed_seconds: currentElapsedSeconds,
      timer_started_at: nextTimerStartedAt,
      updated_at: now,
      updated_by: session?.user?.id || null,
    }

    invalidateTaskViews()
    markTaskMutation(task.id)
    setTasks((prev) => sortTasks(
      [...prev.filter((item) => item.id !== task.id),
        ...(String(selectedListRef.current?.id) === String(movedTask.list_id) ? [movedTask] : [])],
      currentSortModeRef.current, currentSortDirectionRef.current
    ))
    setAllTasks((prev) => prev.map((item) => item.id === task.id ? movedTask : item))
    markSaving()

    const { data, error } = await supabase.from('tasks').update({
      list_id: sheetRoute.targetListId,
      sheet_origin_list_id: sheetRoute.originListId,
      position: targetPosition,
      completed: sheetRoute.completed,
      sheet_contact: oldTaskSnapshot.sheet_contact,
      sheet_completed_by: oldTaskSnapshot.sheet_completed_by,
      timer_elapsed_seconds: currentElapsedSeconds,
      timer_started_at: nextTimerStartedAt,
      updated_at: now,
      updated_by: session?.user?.id || null,
    }).eq('id', task.id).select('*').single()

    if (error) {
      console.error('Σφάλμα μεταφοράς ολοκληρωμένης γραμμής:', error)
      clearTaskMutation(task.id)
      setTasks((prev) => sortTasks(
        [...prev.filter((item) => item.id !== task.id),
          ...(String(selectedListRef.current?.id) === String(oldTaskSnapshot.list_id) ? [oldTaskSnapshot] : [])],
        currentSortModeRef.current, currentSortDirectionRef.current
      ))
      setAllTasks((prev) => prev.map((item) => item.id === task.id ? oldTaskSnapshot : item))
      setSyncStatus('error')
      window.alert('Η μεταφορά δεν αποθηκεύτηκε. Δοκίμασε ξανά.')
      return
    }

    recordTaskChangeForPendingFetch({ eventType: 'UPDATE', old: oldTaskSnapshot, new: data })
    setTasks((prev) => sortTasks(
      [...prev.filter((item) => item.id !== task.id),
        ...(String(selectedListRef.current?.id) === String(data.list_id) ? [data] : [])],
      currentSortModeRef.current, currentSortDirectionRef.current
    ))
    setAllTasks((prev) => prev.map((item) => item.id === task.id ? data : item))
    setSelectedTasks((prev) => prev.filter((id) => id !== task.id))
    if (activeTaskRef.current?.id === task.id) {
      setActiveTask(null)
      setTaskNotes([])
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
    }
    markSynced()
    return
  }

  invalidateTaskViews()
  markTaskMutation(task.id)

  const optimisticTask = {
    ...oldTaskSnapshot,
    completed: newCompleted,
    timer_elapsed_seconds: currentElapsedSeconds,
    timer_started_at: nextTimerStartedAt,
    updated_at: now,
    updated_by: session?.user?.id || null,
  }

  replaceTaskEverywhere(task.id, optimisticTask)
  restoreTaskScrollSnapshot(scrollSnapshot)
  markSaving()

  const { error } = await supabase
    .from('tasks')
    .update({
      completed: newCompleted,
      timer_elapsed_seconds: currentElapsedSeconds,
      timer_started_at: nextTimerStartedAt,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .eq('id', task.id)

  if (error) {
    console.error('Σφάλμα αλλαγής ολοκλήρωσης:', error)
    clearTaskMutation(task.id)
    replaceTaskEverywhere(task.id, oldTaskSnapshot)
    restoreTaskScrollSnapshot(scrollSnapshot)
    setSyncStatus('error')
    return
  }

  markSynced()
}

async function handleToggleStore(task, event) {
  event.preventDefault()
  event.stopPropagation()
  if (isOffline || !task) return

if (selectedTasks.length > 1 && selectedTaskIdSet.has(task.id)) {
  const selectedData = allTasks.filter((t) =>
    selectedTaskIdSet.has(t.id)
  )

  const shouldEnable = selectedData.some((t) => !t.is_store)

  const ids = selectedData.map((t) => t.id)

  const now = new Date().toISOString()

  markSaving()

  setTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            is_store: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  setAllTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            is_store: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  const { error } = await supabase
    .from('tasks')
    .update({
      is_store: shouldEnable,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .in('id', ids)

  if (error) {
    console.error('Σφάλμα bulk καταστήματος:', error)
    setSyncStatus('error')
    return
  }

  markSynced()
  return
}

  const oldTaskSnapshot = snapshotTaskEverywhere(task.id)
  if (!oldTaskSnapshot) return

  const now = new Date().toISOString()
  const newValue = !oldTaskSnapshot.is_store

  invalidateTaskViews()
  markTaskMutation(task.id)

  const optimisticTask = {
    ...oldTaskSnapshot,
    is_store: newValue,
    updated_at: now,
    updated_by: session?.user?.id || null,
  }

  replaceTaskEverywhere(task.id, optimisticTask)
  markSaving()

  const { error } = await supabase
    .from('tasks')
    .update({
      is_store: newValue,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .eq('id', task.id)

  if (error) {
    console.error('Σφάλμα αλλαγής καταστήματος:', error)
    clearTaskMutation(task.id)
    replaceTaskEverywhere(task.id, oldTaskSnapshot)
    setSyncStatus('error')
    return
  }

  markSynced()
}

async function handleToggleSkroutz(task, event) {
  event.preventDefault()
  event.stopPropagation()
  if (isOffline || !task) return

if (selectedTasks.length > 1 && selectedTaskIdSet.has(task.id)) {
  const selectedData = allTasks.filter((t) =>
    selectedTaskIdSet.has(t.id)
  )

  const shouldEnable = selectedData.some((t) => !t.is_skroutz)
  const ids = selectedData.map((t) => t.id)
  const now = new Date().toISOString()

  markSaving()

  setTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            is_skroutz: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  setAllTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            is_skroutz: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  const { error } = await supabase
    .from('tasks')
    .update({
      is_skroutz: shouldEnable,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .in('id', ids)

  if (error) {
    console.error('Σφάλμα bulk Skroutz:', error)
    setSyncStatus('error')
    return
  }

  markSynced()
  return
}

  const oldTaskSnapshot = snapshotTaskEverywhere(task.id)
  if (!oldTaskSnapshot) return

  const now = new Date().toISOString()
  const newValue = !oldTaskSnapshot.is_skroutz

  invalidateTaskViews()
  markTaskMutation(task.id)

  const optimisticTask = {
    ...oldTaskSnapshot,
    is_skroutz: newValue,
    updated_at: now,
    updated_by: session?.user?.id || null,
  }

  replaceTaskEverywhere(task.id, optimisticTask)
  markSaving()

  const { error } = await supabase
    .from('tasks')
    .update({
      is_skroutz: newValue,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .eq('id', task.id)

  if (error) {
    console.error('Σφάλμα αλλαγής Skroutz:', error)
    clearTaskMutation(task.id)
    replaceTaskEverywhere(task.id, oldTaskSnapshot)
    setSyncStatus('error')
    return
  }

  markSynced()
}

async function handleToggleWeighing(task, event) {
  event.preventDefault()
  event.stopPropagation()
  if (isOffline || !task) return

if (selectedTasks.length > 1 && selectedTaskIdSet.has(task.id)) {
  const selectedData = allTasks.filter((t) =>
    selectedTaskIdSet.has(t.id)
  )

  const shouldEnable = selectedData.some((t) => !t.needs_weighing)
  const ids = selectedData.map((t) => t.id)
  const now = new Date().toISOString()

  markSaving()

  setTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            needs_weighing: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  setAllTasks((prev) =>
    prev.map((t) =>
      ids.includes(t.id)
        ? {
            ...t,
            needs_weighing: shouldEnable,
            updated_at: now,
          }
        : t
    )
  )

  const { error } = await supabase
    .from('tasks')
    .update({
      needs_weighing: shouldEnable,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .in('id', ids)

  if (error) {
    console.error('Σφάλμα bulk ογκομέτρησης:', error)
    setSyncStatus('error')
    return
  }

  markSynced()
  return
}

  const oldTaskSnapshot = snapshotTaskEverywhere(task.id)
  if (!oldTaskSnapshot) return

  const now = new Date().toISOString()
  const newValue = !oldTaskSnapshot.needs_weighing

  invalidateTaskViews()
  markTaskMutation(task.id)

  const optimisticTask = {
    ...oldTaskSnapshot,
    needs_weighing: newValue,
    updated_at: now,
    updated_by: session?.user?.id || null,
  }

  replaceTaskEverywhere(task.id, optimisticTask)
  markSaving()

  const { error } = await supabase
    .from('tasks')
    .update({
      needs_weighing: newValue,
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
    .eq('id', task.id)

  if (error) {
    console.error('Σφάλμα αλλαγής ογκομέτρησης:', error)
    clearTaskMutation(task.id)
    replaceTaskEverywhere(task.id, oldTaskSnapshot)
    setSyncStatus('error')
    return
  }

  markSynced()
}

  async function handleDeleteSelected() {
    if (isOffline) return
    if (bulkDeleteInProgressRef.current) return
    if (selectedTasks.length === 0) return

    const idsToDelete = [...selectedTasks]
    const trashCount = idsToDelete.filter((id) => {
      const task = allTasks.find((item) => String(item.id) === String(id))
      const list = lists.find((item) => String(item.id) === String(task?.list_id))
      return TRASH_SHEET_ROLES.includes(list?.sheet_role)
    }).length
    const permanentCount = idsToDelete.length - trashCount
    const label = permanentCount === 0
      ? (idsToDelete.length === 1
          ? 'Να μεταφερθεί η επιλεγμένη εργασία στον Κάδο για 30 ημέρες;'
          : `Να μεταφερθούν ${idsToDelete.length} επιλεγμένες εργασίες στον Κάδο για 30 ημέρες;`)
      : trashCount === 0
        ? (idsToDelete.length === 1
            ? 'Να διαγραφεί οριστικά η επιλεγμένη εργασία;'
            : `Να διαγραφούν οριστικά ${idsToDelete.length} επιλεγμένες εργασίες;`)
        : `Να διαγραφούν ${idsToDelete.length} εργασίες; ${trashCount} θα μπουν στον Κάδο και ${permanentCount} θα διαγραφούν οριστικά.`

    if (!(await confirmAction(label))) return
    if (bulkDeleteInProgressRef.current) return

    const selectedIdSet = new Set(idsToDelete.map(String))
    bulkDeleteInProgressRef.current = true
    setBulkDeleteNotice(null)
    invalidateTaskViews()
    markSaving()
    setBulkProgress({ action: 'Διαγραφή', total: idsToDelete.length, completed: 0 })

    try {
      const confirmed = await deleteTasksInBatches(
        idsToDelete,
        (batch) => supabase.rpc('delete_tasks_atomic', { p_task_ids: batch }),
        (batch, completed, total) => {
          const deletedIds = new Set(batch.map(String))
          invalidateTaskViews()
          setTasks((prev) => prev.filter((task) => !deletedIds.has(String(task.id))))
          setAllTasks((prev) => prev.filter((task) => !deletedIds.has(String(task.id))))
          setSelectedTasks((prev) => prev.filter((id) => !deletedIds.has(String(id))))
          setBulkProgress({ action: 'Διαγραφή', total, completed })

          if (activeTaskRef.current && deletedIds.has(String(activeTaskRef.current.id))) {
            setActiveTask(null)
            setTaskNotes([])
            setEditingTaskTitle(false)
            setEditingNoteId(null)
            setEditingNoteValue('')
          }
        },
      )
      if (permanentCount > 0) requestNoteImageCleanup()
      const loadedTasks = await fetchAllTasks(false)
      const currentListId = selectedListRef.current?.id
      const loadedList = currentListId ? await fetchTasks(currentListId, false, false) : []

      if (!loadedTasks || !loadedList || loadedTasks.some((task) => selectedIdSet.has(String(task.id)))) {
        setSyncStatus('error')
        setBulkDeleteNotice({
          type: 'error',
          text: 'Η βάση επιβεβαίωσε τη διαγραφή, αλλά ο τελικός έλεγχος δεν ολοκληρώθηκε. Ανανέωσε τη σελίδα πριν συνεχίσεις.',
        })
        return
      }

      setSelectionAnchorId(null)
      setBulkDeleteNotice({ type: 'success', text: permanentCount === 0
        ? `Μεταφέρθηκαν ${confirmed} εργασίες στον Κάδο για 30 ημέρες.`
        : trashCount === 0
          ? `Διαγράφηκαν ${confirmed} εργασίες.`
          : `Μεταφέρθηκαν ${trashCount} εργασίες στον Κάδο και διαγράφηκαν οριστικά ${permanentCount}.` })
      markSynced()
    } catch (error) {
      console.error('Σφάλμα μαζικής διαγραφής:', error)
      if (permanentCount > 0 && error.confirmed > 0) requestNoteImageCleanup()
      const confirmed = error.confirmed || 0
      const currentListId = selectedListRef.current?.id
      const [loadedTasks] = await Promise.all([
        fetchAllTasks(false),
        currentListId ? fetchTasks(currentListId, false, false) : Promise.resolve(),
      ])
      if (loadedTasks) {
        const survivingIds = new Set(loadedTasks.map((task) => String(task.id)))
        setSelectedTasks((prev) => prev.filter((id) => survivingIds.has(String(id))))
      }
      setSyncStatus('error')
      setBulkDeleteNotice({
        type: 'error',
        text: loadedTasks
          ? `Η διαγραφή σταμάτησε. Επιβεβαιώθηκαν ${confirmed} από ${idsToDelete.length} εργασίες. Οι λίστες ανανεώθηκαν από τη βάση· μπορείς να επαναλάβεις τη διαγραφή για όσες απέμειναν.`
          : `Η διαγραφή σταμάτησε. Επιβεβαιώθηκαν ${confirmed} από ${idsToDelete.length} εργασίες. Δεν ήταν δυνατή η επαλήθευση των υπόλοιπων· ανανέωσε τη σελίδα πριν συνεχίσεις.`,
      })
    } finally {
      setBulkProgress(null)
      bulkDeleteInProgressRef.current = false
      closeContextMenu()
    }
  }

const selectedTasksData = useMemo(
  () => allTasks.filter((task) => selectedTaskIdSet.has(task.id)),
  [allTasks, selectedTaskIdSet]
)

const hasIncompleteSelected = selectedTasksData.some((t) => !t.completed)
const hasCompletedSelected = selectedTasksData.some((t) => t.completed)

const canBulkComplete =
  selectedTasks.length > 1 &&
  hasIncompleteSelected &&
  !hasCompletedSelected
const canBulkUncomplete =
  selectedTasks.length > 1 &&
  hasCompletedSelected &&
  !hasIncompleteSelected

async function handleCompleteSelectedTasks() {
  if (isOffline) return
  if (selectedTasks.length === 0) return

  const idsToComplete = [...selectedTasks]

  const selectedTaskObjects = tasks.filter((task) =>
    idsToComplete.includes(task.id)
  )

  const incompleteSelectedTasks = selectedTaskObjects.filter(
    (task) => !task.completed
  )

  if (incompleteSelectedTasks.length === 0) {
    window.alert('Οι επιλεγμένες εργασίες είναι ήδη ολοκληρωμένες.')
    return
  }

  const missingReturnStaff = incompleteSelectedTasks.filter((task) =>
    RETURN_SHEET_ROLES.includes(lists.find((list) => String(list.id) === String(task.list_id))?.sheet_role)
    && getMissingCompletionStaff(task).length > 0
  )
  if (missingReturnStaff.length) {
    window.alert(`Συμπλήρωσε «Ποιος μίλησε» και «Ποιος παρέλαβε» στις ${missingReturnStaff.length} γραμμές πριν από τη μαζική ολοκλήρωση.`)
    return
  }

  const label =
    incompleteSelectedTasks.length === 1
      ? 'Να ολοκληρωθεί η επιλεγμένη εργασία;'
      : `Να ολοκληρωθούν ${incompleteSelectedTasks.length} επιλεγμένες εργασίες;`

  if (!(await confirmAction(label))) return

  const now = new Date().toISOString()
  const oldTasks = [...tasks]
  const oldAllTasks = [...allTasks]

  const completedMap = new Map(
    incompleteSelectedTasks.map((task) => [
      task.id,
      {
        completed: true,
        timer_elapsed_seconds: getTaskTimerSeconds(task),
        timer_started_at: null,
        updated_at: now,
        updated_by: session?.user?.id || null,
      },
    ])
  )

  incompleteSelectedTasks.forEach((task) => {
    markTaskMutation(task.id)
  })

  invalidateTaskViews()

  setTasks((prev) =>
    prev.map((task) => {
      const patch = completedMap.get(task.id)
      return patch ? { ...task, ...patch } : task
    })
  )

  setAllTasks((prev) =>
    prev.map((task) => {
      const patch = completedMap.get(task.id)
      return patch ? { ...task, ...patch } : task
    })
  )

  if (activeTask && completedMap.has(activeTask.id)) {
    setActiveTask((prev) => {
      if (!prev) return prev
      const patch = completedMap.get(prev.id)
      return patch ? { ...prev, ...patch } : prev
    })
  }

  markSaving()

const idsToUpdate = incompleteSelectedTasks.map((task) => task.id)

const { error: firstError } = await supabase
  .from('tasks')
  .update({
    completed: true,
    timer_started_at: null,
    updated_at: now,
    updated_by: session?.user?.id || null,
  })
  .in('id', idsToUpdate)

  if (firstError) {
    console.error('Σφάλμα ολοκλήρωσης επιλεγμένων εργασιών:', firstError)

    incompleteSelectedTasks.forEach((task) => {
      clearTaskMutation(task.id)
    })

    setTasks(oldTasks)
    setAllTasks(oldAllTasks)
    setSyncStatus('error')
    return
  }

  if (incompleteSelectedTasks.some((task) => RETURN_SHEET_ROLES.includes(
    lists.find((list) => String(list.id) === String(task.list_id))?.sheet_role
  ))) {
    if (activeTask && idsToUpdate.includes(activeTask.id)) {
      setActiveTask(null)
      setTaskNotes([])
    }
    await Promise.all([
      fetchAllTasks(false),
      selectedListRef.current?.id ? fetchTasks(selectedListRef.current.id, false, false) : Promise.resolve(),
    ])
  }

  setSelectedTasks([])
  setSelectionAnchorId(null)
  closeContextMenu()
  setIsTaskActionsMenuOpen(false)
  setIsMobileTaskMoveMenuOpen(false)
  markSynced()
}

async function handleUncompleteSelectedTasks() {
  if (isOffline) return
  if (selectedTasks.length === 0) return

  const idsToUncomplete = [...selectedTasks]

  const selectedTaskObjects = tasks.filter((task) =>
    idsToUncomplete.includes(task.id)
  )

  const completedSelectedTasks = selectedTaskObjects.filter(
    (task) => task.completed
  )

  if (completedSelectedTasks.length === 0) {
    window.alert('Οι επιλεγμένες εργασίες δεν είναι ολοκληρωμένες.')
    return
  }

  const label =
    completedSelectedTasks.length === 1
      ? 'Να γίνει άρση ολοκλήρωσης της επιλεγμένης εργασίας;'
      : `Να γίνει άρση ολοκλήρωσης ${completedSelectedTasks.length} επιλεγμένων εργασιών;`

  if (!(await confirmAction(label))) return

  const now = new Date().toISOString()
  const oldTasks = [...tasks]
  const oldAllTasks = [...allTasks]

  const uncompletedMap = new Map(
    completedSelectedTasks.map((task) => [
      task.id,
      {
        completed: false,
        timer_started_at: now,
        updated_at: now,
        updated_by: session?.user?.id || null,
      },
    ])
  )

  completedSelectedTasks.forEach((task) => {
    markTaskMutation(task.id)
  })

  invalidateTaskViews()

  setTasks((prev) =>
    prev.map((task) => {
      const patch = uncompletedMap.get(task.id)
      return patch ? { ...task, ...patch } : task
    })
  )

  setAllTasks((prev) =>
    prev.map((task) => {
      const patch = uncompletedMap.get(task.id)
      return patch ? { ...task, ...patch } : task
    })
  )

  if (activeTask && uncompletedMap.has(activeTask.id)) {
    setActiveTask((prev) => {
      if (!prev) return prev
      const patch = uncompletedMap.get(prev.id)
      return patch ? { ...prev, ...patch } : prev
    })
  }

  markSaving()

 const idsToUpdate = completedSelectedTasks.map((task) => task.id)

const { error: firstError } = await supabase
  .from('tasks')
  .update({
    completed: false,
    timer_started_at: now,
    updated_at: now,
    updated_by: session?.user?.id || null,
  })
  .in('id', idsToUpdate)

  if (firstError) {
    console.error('Σφάλμα άρσης ολοκλήρωσης επιλεγμένων εργασιών:', firstError)

    completedSelectedTasks.forEach((task) => {
      clearTaskMutation(task.id)
    })

    setTasks(oldTasks)
    setAllTasks(oldAllTasks)
    setSyncStatus('error')
    return
  }

  if (completedSelectedTasks.some((task) => lists.find(
    (list) => String(list.id) === String(task.list_id)
  )?.sheet_role === 'completed')) {
    if (activeTask && idsToUpdate.includes(activeTask.id)) {
      setActiveTask(null)
      setTaskNotes([])
    }
    await Promise.all([
      fetchAllTasks(false),
      selectedListRef.current?.id ? fetchTasks(selectedListRef.current.id, false, false) : Promise.resolve(),
    ])
  }

  setSelectedTasks([])
  setSelectionAnchorId(null)
  closeContextMenu()
  setIsTaskActionsMenuOpen(false)
  setIsMobileTaskMoveMenuOpen(false)
  markSynced()
}

    async function handleDeleteOneTask(taskId, options = {}) {
  if (isOffline) return

  const { skipConfirm = false } = options
  const task = allTasks.find((t) => t.id === taskId)
  const taskList = lists.find((list) => String(list.id) === String(task?.list_id))
  const usesTrash = TRASH_SHEET_ROLES.includes(taskList?.sheet_role)

  if (!skipConfirm) {
    const label = usesTrash
      ? `Να μεταφερθεί η εργασία "${task?.title || ''}" στον Κάδο για 30 ημέρες;`
      : `Να διαγραφεί οριστικά η εργασία "${task?.title || ''}";`
    if (!(await confirmAction(label))) return
  }

  const oldTasks = [...tasks]
  const oldAllTasks = [...allTasks]
  const oldSelectedTasks = [...selectedTasks]

  setTasks((prev) => prev.filter((taskItem) => taskItem.id !== taskId))
  setAllTasks((prev) => prev.filter((taskItem) => taskItem.id !== taskId))
  setSelectedTasks((prev) => prev.filter((id) => id !== taskId))

  if (activeTask?.id === taskId) {
    setActiveTask(null)
    setTaskNotes([])
    setEditingTaskTitle(false)
    setEditingNoteId(null)
    setEditingNoteValue('')
  }

  markSaving()

  const { data: deletedCount, error } = await supabase.rpc('delete_tasks_atomic', {
    p_task_ids: [taskId],
  })

  if (error || Number(deletedCount) !== 1) {
    console.error('Σφάλμα διαγραφής εργασίας:', error)
    setTasks(oldTasks)
    setAllTasks(oldAllTasks)
    setSelectedTasks(oldSelectedTasks)
    setSyncStatus('error')
    return
  }
  if (!usesTrash) requestNoteImageCleanup()
  closeContextMenu()
  setBulkDeleteNotice({ type: 'success', text: usesTrash
    ? 'Η εργασία μεταφέρθηκε στον Κάδο για 30 ημέρες.'
    : 'Η εργασία διαγράφηκε.' })
  markSynced()
}

  async function fetchTrashPage(offset = 0, listId = trashList?.id) {
    if (!session?.user?.id || !listId) return
    setTrashLoading(true)
    setTrashError('')
    const { data, error } = await supabase.rpc('list_trashed_tasks_for_list', {
      p_list_id: listId,
      p_limit: 51,
      p_offset: offset,
    })
    if (error) {
      console.error('Σφάλμα φόρτωσης Κάδου:', error)
      setTrashError('Δεν μπόρεσα να φορτώσω τον Κάδο. Δοκίμασε ξανά.')
    } else {
      const page = (data || []).slice(0, 50)
      setTrashRows((previous) => offset === 0 ? page : [...previous, ...page])
      setTrashHasMore((data || []).length > 50)
    }
    setTrashLoading(false)
  }

  function openTrash(list) {
    if (!list || !TRASH_SHEET_ROLES.includes(list.sheet_role)) return
    setTrashList(list)
    setTrashOpen(true)
    setTrashRows([])
    setTrashHasMore(false)
    fetchTrashPage(0, list.id)
  }

  async function restoreTaskFromTrash(taskId) {
    if (isOffline || trashRestoringId !== null) return
    setTrashRestoringId(taskId)
    setTrashError('')
    const { data, error } = await supabase.rpc('restore_trashed_task', { p_task_id: taskId })
    if (error || String(data) !== String(taskId)) {
      console.error('Σφάλμα επαναφοράς εργασίας:', error)
      setTrashError('Δεν μπόρεσα να επαναφέρω την εργασία. Δοκίμασε ξανά.')
      setTrashRestoringId(null)
      return
    }

    setTrashRows((previous) => previous.filter((row) => row.task_id !== taskId))
    const listId = selectedListRef.current?.id
    const [allLoaded, listLoaded] = await Promise.all([
      fetchAllTasks(false),
      listId ? fetchTasks(listId, false, false) : Promise.resolve([]),
      fetchTaskNoteCounts(false),
    ])
    if (!allLoaded || !listLoaded) {
      setTrashError('Η εργασία επανήλθε, αλλά η ανανέωση δεν ολοκληρώθηκε. Ανανέωσε τη σελίδα.')
    } else {
      markSynced()
      await fetchTrashPage(0, trashList?.id)
    }
    setTrashRestoringId(null)
  }

  async function handleMoveTaskToList(task, targetList) {
    if (!task || !targetList || isOffline) return
    if (!sameListViewMode(task.list_id, targetList.id)) return
    if (task.list_id === targetList.id) {
      closeContextMenu()
      return
    }

    const oldTasks = [...tasks]
    const remainingTasks = tasks.filter((t) => t.id !== task.id)
    const now = new Date().toISOString()

    setTasks(sortTasks(remainingTasks, currentSortMode, currentSortDirection))
    setAllTasks((prev) =>
      prev.map((t) =>
        t.id === task.id
          ? {
              ...t,
              list_id: targetList.id,
              updated_at: now,
              updated_by: session?.user?.id || null,
            }
          : t
      )
    )
    setSelectedTasks((prev) => prev.filter((id) => id !== task.id))

    if (activeTask?.id === task.id) {
      setActiveTask(null)
      setTaskNotes([])
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
    }

    markSaving()

    const { error } = await supabase
      .from('tasks')
      .update({
        list_id: targetList.id,
        updated_at: now,
        updated_by: session?.user?.id || null,
      })
      .eq('id', task.id)

    if (error) {
      console.error('Σφάλμα μετακίνησης εργασίας:', error)
      setTasks(oldTasks)
      setSyncStatus('error')
      return
    }

    closeContextMenu()
    markSynced()
  }

  async function handleMoveSelectedTasksToList(targetList) {
    if (!targetList || selectedTasks.length === 0 || isOffline) return

    const idsToMove = [...selectedTasks]
    const now = new Date().toISOString()
    const oldTasks = [...tasks]

    const movingTasks = allTasks.filter((task) => idsToMove.includes(task.id))
    if (movingTasks.some((task) => !sameListViewMode(task.list_id, targetList.id))) return
    const hasAnyDifferentList = movingTasks.some((task) => task.list_id !== targetList.id)

    if (!hasAnyDifferentList) {
      closeContextMenu()
      return
    }

    setTasks((prev) =>
      sortTasks(
        prev.filter((task) => !idsToMove.includes(task.id)),
        currentSortMode,
        currentSortDirection
      )
    )

    setAllTasks((prev) =>
      prev.map((task) =>
        idsToMove.includes(task.id)
          ? {
              ...task,
              list_id: targetList.id,
              updated_at: now,
              updated_by: session?.user?.id || null,
            }
          : task
      )
    )

    if (activeTask?.id && idsToMove.includes(activeTask.id)) {
      setActiveTask(null)
      setTaskNotes([])
      setEditingTaskTitle(false)
      setEditingNoteId(null)
      setEditingNoteValue('')
    }

    setSelectedTasks([])
    setSelectionAnchorId(null)

    markSaving()

    const results = await Promise.all(
      idsToMove.map((id) =>
        supabase
          .from('tasks')
          .update({
            list_id: targetList.id,
            updated_at: now,
            updated_by: session?.user?.id || null,
          })
          .eq('id', id)
      )
    )

    const hasError = results.some((result) => result.error)

    if (hasError) {
      console.error('Σφάλμα μετακίνησης πολλαπλών εργασιών:', results)
      setTasks(oldTasks)
      setSyncStatus('error')
      return
    }

    closeContextMenu()
    markSynced()
  }

async function handleShareTasksAsImage() {
  if (!selectedList) return

  const shareTasks = visibleTasks.filter((task) => !task.completed)

  if (shareTasks.length === 0) {
    window.alert('Δεν υπάρχουν μη ολοκληρωμένες εργασίες για κοινοποίηση.')
    return
  }

  const scale = 2
  const width = 900
  const padding = 32
  const cardPadding = 16
  const gap = 12
  const titleFontSize = 26
  const taskFontSize = 18
  const lineHeight = 28
  const maxTextWidth = width - padding * 2 - cardPadding * 2

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')

  ctx.font = `${taskFontSize}px Inter, Roboto, Arial, sans-serif`

  function wrapText(text, maxWidth) {
    const words = String(text || '').split(/\s+/)
    const lines = []
    let line = ''

    words.forEach((word) => {
      const testLine = line ? `${line} ${word}` : word
      if (ctx.measureText(testLine).width > maxWidth && line) {
        lines.push(line)
        line = word
      } else {
        line = testLine
      }
    })

    if (line) lines.push(line)
    return lines
  }

const wrappedTasks = shareTasks.map((task) => ({
  title: task.title || '',
  lines: wrapText(`•  ${task.title || ''}`, maxTextWidth),
}))

  const totalHeight =
    padding +
    titleFontSize +
    24 +
    wrappedTasks.reduce(
      (sum, task) => sum + cardPadding * 2 + task.lines.length * lineHeight + gap,
      0
    ) +
    padding

  canvas.width = width * scale
  canvas.height = totalHeight * scale
  canvas.style.width = `${width}px`
  canvas.style.height = `${totalHeight}px`

  ctx.scale(scale, scale)

  ctx.fillStyle = '#e6f0ff'
  ctx.fillRect(0, 0, width, totalHeight)

  ctx.fillStyle = '#111827'
  ctx.font = `700 ${titleFontSize}px Inter, Roboto, Arial, sans-serif`
  ctx.fillText(selectedList.name || 'Εργασίες', padding, padding + titleFontSize)

  let y = padding + titleFontSize + 24

  wrappedTasks.forEach((task) => {
    const cardHeight = cardPadding * 2 + task.lines.length * lineHeight

    ctx.fillStyle = '#ffffff'
    ctx.strokeStyle = '#d1d5db'
    ctx.lineWidth = 1

    const radius = 10
    const x = padding
    const cardWidth = width - padding * 2

    ctx.beginPath()
    ctx.moveTo(x + radius, y)
    ctx.lineTo(x + cardWidth - radius, y)
    ctx.quadraticCurveTo(x + cardWidth, y, x + cardWidth, y + radius)
    ctx.lineTo(x + cardWidth, y + cardHeight - radius)
    ctx.quadraticCurveTo(x + cardWidth, y + cardHeight, x + cardWidth - radius, y + cardHeight)
    ctx.lineTo(x + radius, y + cardHeight)
    ctx.quadraticCurveTo(x, y + cardHeight, x, y + cardHeight - radius)
    ctx.lineTo(x, y + radius)
    ctx.quadraticCurveTo(x, y, x + radius, y)
    ctx.closePath()
    ctx.fill()
    ctx.stroke()

    ctx.fillStyle = '#111827'
    ctx.font = `400 ${taskFontSize}px Inter, Roboto, Arial, sans-serif`

    task.lines.forEach((line, index) => {
      ctx.fillText(line, x + cardPadding, y + cardPadding + taskFontSize + index * lineHeight)
    })

    y += cardHeight + gap
  })

  canvas.toBlob(async (blob) => {
    if (!blob) {
      window.alert('Δεν ήταν δυνατή η δημιουργία εικόνας.')
      return
    }

    const file = new File([blob], `${selectedList.name || 'tasks'}.png`, {
      type: 'image/png',
    })

    try {
      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          title: selectedList.name || 'Εργασίες',
          files: [file],
        })
        return
      }

      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${selectedList.name || 'tasks'}.png`
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'NotAllowedError') return

      console.error('Σφάλμα κοινοποίησης εικόνας:', error)
      window.alert('Δεν ήταν δυνατή η κοινοποίηση εικόνας.')
    }
  }, 'image/png')
}

function renderBarcodeSvg(value) {
  if (!value) return "";

  try {
    const svg = document.createElementNS(
      "http://www.w3.org/2000/svg",
      "svg"
    );

    JsBarcode(svg, String(value), {
      format: "CODE128",
      displayValue: false,
      width: 0.8,
      height: 20,
      margin: 0,
    });

    return svg.outerHTML;
  } catch (err) {
    console.error(err);
    return "";
  }
}
  async function handlePrintTasks() {
  const browserTitle = 'To Do ΒΡΟΝΤΙΝΟΣ ΜΙΚΕ'
  const pageHeading = taskSearch.trim()
    ? `Αναζήτηση: ${taskSearch.trim()}`
    : `Λίστα: ${selectedList?.name || 'Εργασίες'}`

  const printableTasks = visibleTasks.filter((task) => !task.completed)

  const rows = printableTasks
    .map((task) => {
      const listLine = taskSearch.trim()
        ? `<div style="font-size:11px;color:#666;margin-top:3px;">Λίστα: ${escapeHtml(task.list_name || '—')}</div>`
        : ''
      const measuring = task.needs_weighing
        ? `<div style="font-size:11px;color:#666;margin-top:3px;">Ογκομέτρηση</div>`
        : ''

const barcode = task.barcode
  ? `
    <div class="print-barcode">
      ${renderBarcodeSvg(task.barcode)}
      <div class="print-barcode-value">
        ${escapeHtml(task.barcode)}
      </div>
    </div>
  `
  : ''

return `
  <table class="print-task-table">
    <tr>
      <td class="print-check-cell">
        <div class="print-check"></div>
      </td>
      <td class="print-task-body">
        <div class="print-task-title">${escapeHtml(task.title || '')}</div>
        ${listLine}
        ${measuring}
        ${barcode}
      </td>
    </tr>
  </table>
`
    })
    .join('')

const html = `
  <html>
    <head>
      <title>${escapeHtml(browserTitle)}</title>

<style>
@page{
  margin:6mm;
}

body{
  font-family:Arial,sans-serif;
  margin:0;
  padding:8mm;
}

h1{
  margin-top:0;
  margin-bottom:8px;
  font-size:18px;
}
  .print-task-table{
    width:100%;
    border-collapse:collapse;
    border-bottom:1px solid #ddd;
    page-break-inside:avoid;
    break-inside:avoid;
  }

  .print-task-table tr,
  .print-task-table td{
    page-break-inside:avoid;
    break-inside:avoid;
  }

  .print-check-cell{
    width:24px;
    padding:8px 10px 8px 0;
    vertical-align:top;
  }

  .print-check{
    width:14px;
    height:14px;
    border:1.5px solid #444;
    border-radius:999px;
    box-sizing:border-box;
    margin-top:1px;
  }

.print-task-body{
  padding:7px 0;
  vertical-align:top;
  page-break-inside:avoid;
  break-inside:avoid;
}

.print-task-title{
  font-size:12px;
  font-weight:700;
}

.print-barcode{
  margin-top:2px;
  page-break-inside:avoid;
  break-inside:avoid;
}

.print-barcode-value{
  font-size:12px;
  letter-spacing:1px;
  margin-top:2px;
}

  @media print{
    .print-task-table{
      page-break-inside:avoid !important;
      break-inside:avoid !important;
    }

    .print-task-table tr,
    .print-task-table td,
    .print-task-body,
    .print-barcode{
      page-break-inside:avoid !important;
      break-inside:avoid !important;
    }
  }
</style>

    </head>

    <body>
        <h1>${escapeHtml(pageHeading)}</h1>
        ${rows || '<p style="font-size:13px;">Δεν υπάρχουν μη ολοκληρωμένες εργασίες.</p>'}
      </body>
    </html>
  `

  const printFrame = document.createElement('iframe')
  printFrame.style.position = 'fixed'
  printFrame.style.right = '0'
  printFrame.style.bottom = '0'
  printFrame.style.width = '0'
  printFrame.style.height = '0'
  printFrame.style.border = '0'
  printFrame.setAttribute('aria-hidden', 'true')

  document.body.appendChild(printFrame)

  const frameWindow = printFrame.contentWindow
  const frameDocument = printFrame.contentDocument || frameWindow?.document

  if (!frameWindow || !frameDocument) {
    document.body.removeChild(printFrame)
    return
  }

  frameDocument.open()
  frameDocument.write(html)
  frameDocument.close()

  const cleanup = () => {
    window.setTimeout(() => {
      if (document.body.contains(printFrame)) {
        document.body.removeChild(printFrame)
      }
    }, 500)
  }

  frameWindow.onafterprint = cleanup

  window.setTimeout(() => {
    frameWindow.focus()
    frameWindow.print()
    cleanup()
  }, 250)
}

  async function handleSelectNoteImages(files) {
    if (!activeTask || isOffline || noteSubmittingRef.current || imagePreparingRef.current) return
    if (pendingNoteImages.length + files.length > NOTE_IMAGE_MAX_COUNT) {
      setNoteImageError('Μέχρι 20 εικόνες ανά σημείωση.')
      return
    }

    const taskId = activeTask.id
    const generation = imageSelectionGenerationRef.current
    imagePreparingRef.current = true
    setImagePreparing(true)
    setNoteImageError('')
    let imagesToSave = null
    try {
      const prepared = []
      for (const file of files) prepared.push(await prepareNoteImage(file))
      if (generation === imageSelectionGenerationRef.current
          && String(activeTaskRef.current?.id) === String(taskId)) {
        imagesToSave = [...pendingNoteImages, ...prepared]
        setPendingNoteImages(imagesToSave)
      }
    } catch (error) {
      if (generation === imageSelectionGenerationRef.current
          && String(activeTaskRef.current?.id) === String(taskId)) {
        setNoteImageError(error.message || 'Δεν μπόρεσα να ετοιμάσω τις φωτογραφίες.')
      }
    } finally {
      imagePreparingRef.current = false
      setImagePreparing(false)
    }
    if (imagesToSave) await handleAddNoteFromEnter(imagesToSave)
  }

  async function handleAddNoteFromEnter(filesOverride = null) {
  const content = newNoteText.trim()
  const files = filesOverride || pendingNoteImages
  if ((!content && files.length === 0) || !activeTask || isOffline
      || noteSubmittingRef.current || imagePreparingRef.current) return

  const taskId = activeTask.id
  const generation = imageSelectionGenerationRef.current
  noteSubmittingRef.current = true
  setNoteSubmitting(true)
  setNoteImageError('')

  markSaving()
  const uploadedPaths = []
  let noteCreated = false

  try {
    for (const file of files) uploadedPaths.push(await uploadNoteImage(taskId, file))
  const { data, error } = await supabase
    .from('task_notes')
    .insert([
      {
        task_id: taskId,
        content,
        image_path: uploadedPaths[0] || null,
        image_paths: uploadedPaths.slice(1),
        completed: false,
        created_by: session?.user?.id || null,
        updated_by: session?.user?.id || null,
      },
    ])
    .select()
    .single()

  if (error) throw error
  noteCreated = true

  markNoteMutation(data.id)
  latestTaskNoteCountsFetchIdRef.current += 1
  const pendingNotesFetch = noteChangesForFetchRef.current
  if (pendingNotesFetch?.taskKey === String(data.task_id)) {
    pendingNotesFetch.changes.set(String(data.id), { eventType: 'INSERT', new: data })
  }

  const now = new Date().toISOString()
  if (String(activeTaskRef.current?.id) === String(taskId)) {
    setTaskNotes((prev) => sortNotes([...prev, data]))
    setNewNoteText('')
    setPendingNoteImages([])
  }
  setNoteCountsByTask((prev) => ({
    ...prev,
    [data.task_id]: (prev[data.task_id] || 0) + 1,
  }))
  scheduleRealtimeRefresh('notes', () => fetchTaskNoteCounts(false), 300)
  updateTaskEverywhere(taskId, {
    updated_at: now,
    updated_by: session?.user?.id || null,
  })

  await supabase
    .from('tasks')
    .update({ updated_at: now, updated_by: session?.user?.id || null })
    .eq('id', taskId)

  markSynced()
  } catch (error) {
    console.error('Σφάλμα προσθήκης σημείωσης:', error)
    if (!noteCreated) await Promise.all(uploadedPaths.map(removeAbandonedNoteImage))
    if (generation === imageSelectionGenerationRef.current
        && String(activeTaskRef.current?.id) === String(taskId)) {
      setNoteImageError(error.message || 'Δεν αποθηκεύτηκαν οι φωτογραφίες.')
    }
    setSyncStatus('error')
  } finally {
    noteSubmittingRef.current = false
    setNoteSubmitting(false)
  }
}

  async function handleAttachNoteImage(note, files) {
    if (isOffline || !note || uploadingNoteIdsRef.current.size > 0) return
    if (getNoteImagePaths(note).length + files.length > NOTE_IMAGE_MAX_COUNT) {
      setNoteImageError('Μέχρι 20 εικόνες ανά σημείωση.')
      return
    }

    uploadingNoteIdsRef.current.add(note.id)
    setUploadingNoteId(note.id)
    setNoteImageError('')
    markSaving()
    const uploadedPaths = []
    try {
      const prepared = []
      for (const file of files) prepared.push(await prepareNoteImage(file))
      for (const file of prepared) uploadedPaths.push(await uploadNoteImage(note.task_id, file))
      const { data, error } = await supabase.rpc('append_task_note_images', {
        p_note_id: note.id,
        p_paths: uploadedPaths,
      })
      if (error || !data?.id) throw error || new Error('Δεν αποθηκεύτηκαν οι εικόνες.')

      if (String(activeTaskRef.current?.id) === String(note.task_id)) {
        setTaskNotes((prev) => sortNotes(prev.map((item) => item.id === note.id ? data : item)))
      }
      const now = new Date().toISOString()
      updateTaskEverywhere(note.task_id, { updated_at: now, updated_by: session?.user?.id || null })
      await supabase.from('tasks').update({ updated_at: now, updated_by: session?.user?.id || null })
        .eq('id', note.task_id)
      markSynced()
    } catch (error) {
      console.error('Σφάλμα επισύναψης εικόνας:', error)
      await Promise.all(uploadedPaths.map(removeAbandonedNoteImage))
      setNoteImageError(error.message || 'Δεν αποθηκεύτηκαν οι εικόνες.')
      setSyncStatus('error')
    } finally {
      uploadingNoteIdsRef.current.delete(note.id)
      setUploadingNoteId(null)
    }
  }

  async function handleRemoveNoteImage(note, path) {
    if (isOffline || !note || uploadingNoteIdsRef.current.size > 0) return
    if (!(await confirmAction('Να αφαιρεθεί η εικόνα από τη σημείωση;'))) return
    if (!String(note.content || '').trim() && getNoteImagePaths(note).length === 1) {
      await handleDeleteNote(note.id, true)
      return
    }

    uploadingNoteIdsRef.current.add(note.id)
    setUploadingNoteId(note.id)
    setNoteImageError('')
    markSaving()
    try {
      const { data, error } = await supabase.rpc('remove_task_note_image', {
        p_note_id: note.id,
        p_path: path,
      })
      if (error || !data?.id) throw error || new Error('Δεν αφαιρέθηκε η εικόνα.')
      if (String(activeTaskRef.current?.id) === String(note.task_id)) {
        setTaskNotes((prev) => sortNotes(prev.map((item) => item.id === note.id ? data : item)))
      }
      const now = new Date().toISOString()
      updateTaskEverywhere(note.task_id, { updated_at: now, updated_by: session?.user?.id || null })
      await supabase.from('tasks').update({ updated_at: now, updated_by: session?.user?.id || null })
        .eq('id', note.task_id)
      requestNoteImageCleanup()
      markSynced()
    } catch (error) {
      console.error('Σφάλμα αφαίρεσης εικόνας:', error)
      setNoteImageError(error.message || 'Δεν αφαιρέθηκε η εικόνα.')
      setSyncStatus('error')
    } finally {
      uploadingNoteIdsRef.current.delete(note.id)
      setUploadingNoteId(null)
    }
  }

  async function handleDownloadNoteImages(note) {
    const paths = getNoteImagePaths(note)
    if (isOffline || !paths.length || downloadingNoteRef.current) return

    downloadingNoteRef.current = true
    setDownloadingNoteId(note.id)
    setNoteImageError('')
    const fileName = `task-${note.task_id}-note-${note.id}-images.zip`
    const desktop = isDesktopApp()

    try {
      const filePath = desktop ? await save({
        defaultPath: fileName,
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
      }) : null
      if (desktop && !filePath) return

      const archive = await createNoteImagesArchive(paths, async (path) => {
        const { data, error } = await supabase.storage.from(NOTE_IMAGE_BUCKET).download(path)
        if (error || !data) throw error || new Error('Δεν βρέθηκε η εικόνα.')
        return data
      })

      if (filePath) {
        await writeFile(filePath, new Uint8Array(await archive.arrayBuffer()))
      } else {
        const url = URL.createObjectURL(archive)
        const link = document.createElement('a')
        link.href = url
        link.download = fileName
        document.body.appendChild(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
    } catch (error) {
      console.error('Σφάλμα λήψης εικόνων σημείωσης:', error)
      setNoteImageError('Δεν κατέβηκαν όλες οι εικόνες. Δοκίμασε ξανά.')
    } finally {
      downloadingNoteRef.current = false
      setDownloadingNoteId(null)
    }
  }

  async function handleToggleNoteCompleted(note) {
    if (isOffline) return

    const oldNotes = [...taskNotes]
    const newValue = !note.completed
    const now = new Date().toISOString()

    setTaskNotes(
      sortNotes(taskNotes.map((n) => (n.id === note.id ? { ...n, completed: newValue } : n)))
    )

    if (activeTask?.id) {
      updateTaskEverywhere(activeTask.id, {
        updated_at: now,
        updated_by: session?.user?.id || null,
      })
    }

    markSaving()

    const noteResult = await supabase
      .from('task_notes')
      .update({ completed: newValue, updated_by: session?.user?.id || null })
      .eq('id', note.id)

    if (noteResult.error) {
      console.error('Σφάλμα αλλαγής ολοκλήρωσης σημείωσης:', noteResult.error)
      setTaskNotes(oldNotes)
      setSyncStatus('error')
      return
    }

    if (activeTask?.id) {
      const taskResult = await supabase
        .from('tasks')
        .update({ updated_at: now, updated_by: session?.user?.id || null })
        .eq('id', activeTask.id)

      if (taskResult.error) {
        console.error('Σφάλμα ενημέρωσης task μετά από αλλαγή σημείωσης:', taskResult.error)
      }
    }

    markSynced()
  }

async function handleDeleteNote(noteId, skipConfirm = false) {
  if (isOffline) return
  if (!skipConfirm && !(await confirmAction('Να διαγραφεί η σημείωση;'))) return

  const oldNotes = [...taskNotes]
  const oldNoteCounts = { ...noteCountsByTask }
  const noteToDelete = taskNotes.find((n) => n.id === noteId)
  const now = new Date().toISOString()

  setTaskNotes((prev) => prev.filter((note) => note.id !== noteId))

  if (noteToDelete?.task_id) {
    latestTaskNoteCountsFetchIdRef.current += 1
    const pendingNotesFetch = noteChangesForFetchRef.current
    if (pendingNotesFetch?.taskKey === String(noteToDelete.task_id)) {
      pendingNotesFetch.changes.set(String(noteId), { eventType: 'DELETE', old: noteToDelete })
    }
    setNoteCountsByTask((prev) => ({
      ...prev,
      [noteToDelete.task_id]: Math.max(0, (prev[noteToDelete.task_id] || 0) - 1),
    }))
  }

  if (activeTask?.id) {
    updateTaskEverywhere(activeTask.id, {
      updated_at: now,
      updated_by: session?.user?.id || null,
    })
  }

  if (editingNoteIdRef.current === noteId) {
    setEditingNoteId(null)
    setEditingNoteValue('')
  }

  markNoteMutation(noteId)
  markSaving()

  const noteResult = await supabase.from('task_notes').delete().eq('id', noteId)

  if (noteResult.error) {
    console.error('Σφάλμα διαγραφής σημείωσης:', noteResult.error)
    clearNoteMutation(noteId)
    noteChangesForFetchRef.current?.changes.delete(String(noteId))
    setTaskNotes(oldNotes)
    setNoteCountsByTask(oldNoteCounts)
    scheduleRealtimeRefresh('notes', () => fetchTaskNoteCounts(false), 300)
    setSyncStatus('error')
    return
  }

  if (getNoteImagePaths(noteToDelete).length) requestNoteImageCleanup()

  scheduleRealtimeRefresh('notes', () => fetchTaskNoteCounts(false), 300)

  if (activeTask?.id) {
    const taskResult = await supabase
      .from('tasks')
      .update({ updated_at: now, updated_by: session?.user?.id || null })
      .eq('id', activeTask.id)

    if (taskResult.error) {
      console.error('Σφάλμα ενημέρωσης task μετά από διαγραφή σημείωσης:', taskResult.error)
    }
  }

  closeContextMenu()
  markSynced()
}

    function handleTaskRightClick(event, task) {
  if (isTouchDevice) {
    event.preventDefault()
    event.stopPropagation()
    return
  }

  event.preventDefault()
  event.stopPropagation()

  if (selectedTasks.length > 1 && selectedTaskIdSet.has(task.id)) {
    setContextMenu({
      type: 'task_multi',
      x: event.clientX,
      y: event.clientY,
    })
    setMoveMenuOpen(false)
    setMultiMoveMenuOpen(false)
    return
  }

  setContextMenu({
    type: 'task',
    x: event.clientX,
    y: event.clientY,
    task,
  })
  setMoveMenuOpen(false)
  setMultiMoveMenuOpen(false)
}

 function handleListRightClick(event, list) {
  event.preventDefault()
  event.stopPropagation()

  if (isMobile && event.pointerType === 'touch') {
    return
  }

  const currentIds = selectedListsRef.current
  const included = currentIds.includes(list.id)
  const effectiveIds = included ? currentIds : [list.id]
  const effectiveLists = lists.filter((item) => effectiveIds.includes(item.id))

  if (!included) {
    setSelectedList(list)
    setSelectedLists([list.id])
    setListSelectionAnchorId(list.id)
  }

  const canBulkManage =
    effectiveLists.length > 0 &&
    effectiveLists.every((item) => item.owner_user_id === session?.user?.id)

  const canBulkLeave =
    effectiveLists.length > 0 &&
    effectiveLists.every((item) => item.owner_user_id !== session?.user?.id)

  setContextMenu({
    type: effectiveLists.length > 1 ? 'list_multi' : 'list',
    x: event.clientX,
    y: event.clientY,
    list,
    lists: effectiveLists,
    canBulkManage,
    canBulkLeave,
  })
  setMoveMenuOpen(false)
  setMultiMoveMenuOpen(false)
}

  function handleNoteRightClick(event, note) {
    event.preventDefault()
    event.stopPropagation()

    setContextMenu({
      type: 'note',
      x: event.clientX,
      y: event.clientY,
      note,
    })
    setMoveMenuOpen(false)
    setMultiMoveMenuOpen(false)
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

 if (authLoading || !splashReady) {
  return (
    <div style={{
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '100vh',
  background: 'var(--bg)',
  flexDirection: 'column',
  gap: '20px',
  animation: 'fadeIn 0.9s ease-out'
}}>
      
      <img
        src={logo}
        alt="Brontinos Logo"
        style={{
          maxWidth: '240px',
          width: '75%',
          height: 'auto',
          objectFit: 'contain'
        }}
      />

      <div style={{
        fontSize: '14px',
        color: 'var(--muted)'
      }}>
        Σύνδεση...
      </div>

    </div>
  )
}

  if (!session || authMode === 'update-password') {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--bg)',
          color: 'var(--text)',
          padding: '24px',
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: '380px',
            background: 'var(--panel)',
            border: '1px solid var(--border)',
            borderRadius: '12px',
            padding: '24px',
            boxShadow: 'var(--shadow)',
          }}
        >
          <h2 style={{ margin: '0 0 16px 0', fontSize: '20px' }}>
            {authMode === 'signin'
  ? 'Σύνδεση'
  : authMode === 'signup'
    ? 'Εγγραφή'
    : authMode === 'reset'
      ? 'Επαναφορά κωδικού'
      : 'Νέος κωδικός'}
          </h2>

<form
            onSubmit={
  authMode === 'signin'
    ? handleSignIn
    : authMode === 'signup'
      ? handleSignUp
      : authMode === 'reset'
        ? handleForgotPassword
        : handleUpdatePassword
}
            style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}
          >
            <input
              type="email"
              placeholder="Email"
              value={authEmail}
              onChange={(e) => setAuthEmail(e.target.value)}
              className="task-input"
              autoComplete="email"
            />

            {authMode !== 'reset' && (
  <input
    type="password"
    placeholder={authMode === 'update-password' ? 'Νέος κωδικός' : 'Κωδικός'}
    value={authPassword}
    onChange={(e) => setAuthPassword(e.target.value)}
    className="task-input"
    autoComplete={authMode === 'signin' ? 'current-password' : 'new-password'}
  />
)}

{authMode === 'signin' && (
  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', marginTop: '8px' }}>
    <input
      type="checkbox"
      checked={rememberLogin}
      onChange={(e) => {
        const checked = e.target.checked
        setRememberLogin(checked)

        if (!checked) {
          localStorage.removeItem('rememberLogin')
          localStorage.removeItem('savedLoginEmail')
          localStorage.removeItem('savedLoginPassword')
        }
      }}
    />
    Αποθήκευση στοιχείων σύνδεσης
  </label>
)}

{authMode === 'signin' && rememberLogin && (
  <button
    type="button"
    style={{
      background: 'none',
      border: 'none',
      padding: 0,
      marginTop: '6px',
      color: 'var(--muted)',
      fontSize: '12px',
      textDecoration: 'underline',
      cursor: 'pointer',
      alignSelf: 'flex-start',
    }}
    onClick={() => {
      localStorage.removeItem('rememberLogin')
      localStorage.removeItem('savedLoginEmail')
      localStorage.removeItem('savedLoginPassword')

      setRememberLogin(false)
      setAuthEmail('')
      setAuthPassword('')

      setAuthMessage('Τα αποθηκευμένα στοιχεία διαγράφηκαν.')
      setAuthError('')
    }}
  >
    Διαγραφή αποθηκευμένων στοιχείων
  </button>
)}
            {authError && (
              <div style={{ color: 'var(--red)', fontSize: '12px', lineHeight: 1.4 }}>
                {authError}
              </div>
            )}

            {authMessage && (
              <div style={{ color: 'var(--green)', fontSize: '12px', lineHeight: 1.4 }}>
                {authMessage}
              </div>
            )}

<button
  type="submit"
  className="add-button"
  disabled={authResetLoading || resetCooldown > 0}
>
  {authMode === 'signin'
    ? 'Σύνδεση'
    : authMode === 'signup'
      ? 'Εγγραφή'
      : authMode === 'reset'
        ? authResetLoading
          ? 'Αποστολή...'
          : resetCooldown > 0
            ? `Ξαναδοκίμασε σε ${resetCooldown}s`
            : 'Στείλε email επαναφοράς'
        : 'Αλλαγή κωδικού'}
</button>
          </form>
{authMode === 'signin' && (
  <button
    type="button"
    className="theme-toggle"
    style={{ marginTop: '8px', width: '100%' }}
    onClick={() => {
      setAuthError('')
      setAuthMessage('')
      setAuthPassword('')
      setAuthMode('reset')
    }}
  >
    Ξέχασες τον κωδικό;
  </button>
)}

{(authMode === 'reset' || authMode === 'update-password') && (
  <button
    type="button"
    className="theme-toggle"
    style={{ marginTop: '8px', width: '100%' }}
    onClick={() => {
      setAuthError('')
      setAuthMessage('')
      setAuthPassword('')
      setAuthMode('signin')
    }}
  >
    Πίσω στη σύνδεση
  </button>
)}

         <button
  type="button"
  className="theme-toggle"
  style={{ marginTop: '12px', width: '100%' }}
  onClick={() => {
    setAuthError('')
    setAuthMessage('')
    setAuthPassword('')
    setAuthMode((prev) => (prev === 'signin' ? 'signup' : 'signin'))
  }}
>
  {authMode === 'signin'
    ? 'Δεν έχεις λογαριασμό; Εγγραφή'
    : 'Έχεις ήδη λογαριασμό; Σύνδεση'}
</button>


        </div>
      </div>
    )
  }

  return (
  <>
    {trashOpen && (
      <div className="trash-backdrop" onClick={() => setTrashOpen(false)}>
        <section className="trash-dialog" role="dialog" aria-modal="true" aria-label="Κάδος εργασιών" onClick={(event) => event.stopPropagation()}>
          <div className="trash-header">
            <h2>Κάδος: {trashList?.name}</h2>
            <button type="button" className="theme-toggle" aria-label="Κλείσιμο Κάδου" onClick={() => setTrashOpen(false)}>✕</button>
          </div>
          <p className="trash-hint">Οι εργασίες, οι σημειώσεις και οι φωτογραφίες τους επαναφέρονται για 30 ημέρες. Έπειτα διαγράφονται αυτόματα.</p>
          {trashError && <p className="trash-error" role="alert">{trashError}</p>}
          <div className="trash-list">
            {!trashLoading && trashRows.length === 0 && !trashError && <p className="trash-empty">Ο Κάδος είναι άδειος.</p>}
            {trashRows.map((row) => (
              <div className="trash-row" key={row.task_id}>
                <div className="trash-row-info">
                  <strong>{row.title}</strong>
                  <span>{row.list_name} · {new Date(row.deleted_at).toLocaleString('el-GR')}</span>
                </div>
                {row.can_restore && (
                  <button type="button" className="trash-restore" disabled={isOffline || trashRestoringId !== null} onClick={() => restoreTaskFromTrash(row.task_id)}>
                    {trashRestoringId === row.task_id ? 'Επαναφορά…' : 'Επαναφορά'}
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="trash-footer">
            {trashHasMore && <button type="button" className="theme-toggle" disabled={trashLoading} onClick={() => fetchTrashPage(trashRows.length)}>Περισσότερα</button>}
            <button type="button" className="theme-toggle" disabled={trashLoading} onClick={() => fetchTrashPage(0)}>{trashLoading ? 'Φόρτωση…' : 'Ανανέωση'}</button>
          </div>
        </section>
      </div>
    )}
    {isAdminLogsOpen && isAdminLogsUser && (
      <AdminLogsPanel
  onDownloadTask={downloadAdminLogsCsv}
  search={adminLogsSearch}
  setSearch={setAdminLogsSearch}
  dateFrom={adminLogsDateFrom}
  setDateFrom={setAdminLogsDateFrom}
  dateTo={adminLogsDateTo}
  setDateTo={setAdminLogsDateTo}
  results={adminLogsResults}
  loading={adminLogsLoading}
  error={adminLogsError}
  onClose={() => setIsAdminLogsOpen(false)}
  onDownloadAll={downloadAdminLogsCsv}
  downloading={adminLogsDownloading}
/>
    )}

    <DndContext
        sensors={dndSensors}
        collisionDetection={collisionDetectionStrategy}
        onDragStart={handleGlobalDragStart}
        onDragOver={handleGlobalDragOver}
        onDragEnd={handleGlobalDragEnd}
        onDragCancel={handleAnyDragEnd}
      >
      <div
        className={`app ${isResizingSidebar || isResizingDetails ? 'is-resizing' : ''}`}
        ref={appRef}
      >

{isMobile && mobileView !== 'lists' && (
  <button
    type="button"
    className="mobile-floating-back"
    onClick={() => {
      if (mobileView === 'tasks' && selectedTasks.length > 0) {
        setSelectedTasks([])
        setSelectionAnchorId(null)
        return
      }

      if (mobileView === 'details') {
  setSelectedTasks([])
  setSelectionAnchorId(null)

  if (openedTaskFromMobileSearchRef.current) {
    openedTaskFromMobileSearchRef.current = false
    navigateMobile('search')

    requestAnimationFrame(() => {
      const searchScrollArea = document.querySelector('.mobile-search-results')
      if (searchScrollArea) {
        searchScrollArea.scrollTop = mobileSearchScrollTopRef.current
      }
    })

    return
  }

  navigateMobile('tasks')
  return
}

      if (mobileView === 'search') {
        setSelectedList(null)
        setSelectedLists([])
        setListSelectionAnchorId(null)
        navigateMobile('lists')
        return
      }

      setSelectedList(null)
      setSelectedLists([])
      setListSelectionAnchorId(null)
      navigateMobile('lists')
    }}
    aria-label={
      mobileView === 'tasks' && selectedTasks.length > 0
        ? 'Αποεπιλογή εργασιών'
        : 'Back'
    }
    title={
      mobileView === 'tasks' && selectedTasks.length > 0
        ? 'Αποεπιλογή εργασιών'
        : 'Back'
    }
  >
    {mobileView === 'tasks' && selectedTasks.length > 0 ? '×' : '‹'}
  </button>
)}<div
  className={`sidebar ${
  isMobile
    ? `mobile-screen ${
        mobileDirection === 'forward' ? 'mobile-slide-forward' : 'mobile-slide-back'
      }`
    : ''
}`}
  style={
    isMobile
      ? {
          display: mobileView === 'lists' ? 'flex' : 'none',
          width: '100%',
          minWidth: '100%',
        }
      : { width: `${sidebarWidth}px`, minWidth: `${sidebarWidth}px` }
  }
>
  <div className="sidebar-fixed-header">
  <div className="sidebar-top">
  <h2>Λίστες</h2>

  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px' }}>
<div style={{ display: 'flex', gap: '6px' }}>
  <div className="desktop-zoom-controls">
  <button className="theme-toggle" type="button" onClick={zoomOut}>
    −
  </button>

  <button className="theme-toggle" type="button" onClick={zoomReset}>
    {Math.round(uiScale * 100)}%
  </button>

  <button className="theme-toggle" type="button" onClick={zoomIn}>
    +
  </button>
</div>

  <button
    className="theme-toggle"
    onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
  >
    {theme === 'light' ? 'Dark' : 'Light'}
  </button>

  {isAdminLogsUser && (
    <button
      className="theme-toggle"
      type="button"
      onClick={() => {
        setAdminLogsSearch('')
        setAdminLogsResults([])
        setAdminLogsError('')
        setAdminLogsDateFrom('')
        setAdminLogsDateTo('')
        setIsAdminLogsOpen(true)
      }}
    >
      Logs
    </button>
  )}


</div>

  </div>
</div>

<div className="sidebar-user-row">
  <div
  className={`user-menu-wrap ${isUserMenuOpen ? 'open' : ''}`}
  ref={userMenuRef}
>
    <button
      type="button"
      className="user-menu-trigger"
      onClick={() => setIsUserMenuOpen((v) => !v)}
    >
      {session.user.email}
    </button>

    {isUserMenuOpen && (
      <div className="user-menu-dropdown">
<button
  type="button"
  className="user-menu-logout"
  onClick={() => {
    setIsUserMenuOpen(false)
    handleSignOut()
  }}
>
  Έξοδος
</button>
      </div>
    )}
  </div>

  {isMobile && (
    <button
      type="button"
      className="mobile-search-trigger"
      onClick={() => navigateMobile('search')}
    >
      ⌕
    </button>
  )}
</div>  

</div>

{bulkProgress && (
  <div className="bulk-progress">
    {bulkProgress.action} {bulkProgress.completed === undefined ? '' : `${bulkProgress.completed}/`}{bulkProgress.total} εργασιών...
  </div>
)}

{bulkDeleteNotice && (
  <div className={`bulk-delete-notice ${bulkDeleteNotice.type}`} role="status">
    {bulkDeleteNotice.text}
  </div>
)}

<div className={`sync-indicator ${syncStatus}`}>
  <span className="sync-dot" />
  <span>{syncText}</span>
</div>

    {isOffline && (
      <div
        style={{
          marginBottom: '8px',
          padding: '8px',
          border: '1px solid var(--red)',
          borderRadius: '8px',
          background: 'var(--danger-bg)',
          color: 'var(--text)',
          fontSize: '11px',
          lineHeight: 1.4,
        }}
      >
        Δεν υπάρχει σύνδεση στο internet. Οι αλλαγές δεν αποθηκεύονται μέχρι να επανέλθει η σύνδεση.
      </div>
    )}

    
           {!isMobile && (
  <div className="task-search-box">
    <div className="task-search-wrapper">
      <input
        type="text"
        className="task-search-input"
        placeholder="Αναζήτηση εργασίας σε όλες τις λίστες..."
        value={taskSearch}
        onChange={(e) => setTaskSearch(e.target.value)}
      />
      {taskSearch.trim() !== '' && (
        <button
          className="task-search-clear"
          type="button"
          onClick={() => setTaskSearch('')}
          title="Καθαρισμός αναζήτησης"
        >
          ✕
        </button>
      )}
    </div>
  </div>
)}
  <div className="sidebar-scroll-area">


            {loadingLists ? (
              <p>Φόρτωση...</p>
            ) : lists.length === 0 ? (
              <p>Δεν βρέθηκαν λίστες.</p>
            ) : (
              <SortableContext
                items={lists.map((list) => getListDndId(list.id))}
                strategy={verticalListSortingStrategy}
              >
                  <div className="list-container">
                    {lists.map((list) => {
                      const showTopLine =
                        dropIndicator &&
                        dropIndicator.targetListId === list.id &&
                        dropIndicator.position === 'top'

                      const showBottomLine =
                        dropIndicator &&
                        dropIndicator.targetListId === list.id &&
                        dropIndicator.position === 'bottom'

                      const isSameList =
  String(activeDraggedTask?.list_id) === String(list.id)

const taskDropActive =
  !isSameList &&
  (
    taskDropListId === list.id ||
    String(hoveredTaskListId) === String(list.id)
  )
                      const incompleteCount = incompleteCountByList[list.id] || 0
                      const completedCount = completedCountByList[list.id] || 0

                      return (
                        <TaskListDropZone
                          key={list.id}
                          listId={list.id}
                          disabled={isOffline}
                          className={`list-drop-wrapper ${showTopLine ? 'drop-top' : ''} ${showBottomLine ? 'drop-bottom' : ''}`}
                          forceActive={taskDropActive}
                        >
                          <div
                            onDragOver={(event) => handleListDragOver(event, list.id)}
                            onDrop={(event) => {
                              event.preventDefault()
                              handleListDrop(list.id)
                            }}
                          >
                            <SortableListItem
                              list={list}
                              isActive={selectedLists.includes(list.id)}
                              isDraggingNative={draggedListId === list.id}
                              incompleteCount={incompleteCount}
                              completedCount={completedCount}
                              onClick={(event) => handleListClick(list, event)}
                              onContextMenu={(event) => handleListRightClick(event, list)}
                            />
                          </div>
                        </TaskListDropZone>
                      )
                    })}
                  </div>
              </SortableContext>
            )}
          </div>

          <form className="add-list-form add-list-form-bottom" onSubmit={handleAddList}>
            <input
              type="text"
              placeholder="Νέα λίστα..."
              value={newListName}
              onChange={(e) => setNewListName(e.target.value)}
              className="list-input"
              disabled={isOffline}
            />
            <button type="submit" className="add-list-button" disabled={isOffline}>
              +
            </button>
          </form>
        </div>

        

        <div
          className="column-resizer left"
          style={isMobile ? { display: 'none' } : undefined}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setIsResizingSidebar(true)
          }}
          title="Αλλαγή πλάτους αριστερής στήλης"
        />

        <div
  ref={mainRef}
  className={`main ${activeTask ? 'with-details' : ''} ${
  isMobile
    ? `mobile-screen ${
        mobileDirection === 'forward' ? 'mobile-slide-forward' : 'mobile-slide-back'
      }`
    : ''
}`}
style={
  isMobile
    ? {
        display: mobileView === 'tasks' || mobileView === 'search' ? 'flex' : 'none',
        width: '100%',
      }
    : undefined
}
          tabIndex={0}
          onMouseDown={(e) => {
            const tagName = e.target?.tagName
            const isInputLike =
              tagName === 'INPUT' ||
              tagName === 'TEXTAREA' ||
              tagName === 'SELECT' ||
              tagName === 'BUTTON'

            if (!isInputLike) {
              mainRef.current?.focus()
            }
          }}
        >
          {loadingLists ? (
  <div style={{ padding: 16 }}>
    <div className="skeleton" style={{ height: 24, marginBottom: 12 }} />
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
  </div>
) : invitesLoading ? (
  null
) : groupedPendingInvites.length > 0 ? (
            <div className="invites-banner">
              <h3>Προσκλήσεις σε λίστες</h3>
              {groupedPendingInvites.map((group) => {
                const inviteIds = group.invites.map((invite) => invite.id)
                const loadingKey = inviteIds.join(',')
                const isLoading = inviteActionLoading === loadingKey

                return (
                  <div key={group.key} className="invite-item">
                    <span>
                      {group.listNames.length === 1 ? (
                        <>
                          Έχεις εκκρεμή πρόσκληση για λίστα{' '}
                          <strong>{group.listNames[0]}</strong>
                        </>
                      ) : (
                        <>
                          Έχεις εκκρεμή πρόσκληση για λίστες{' '}
                          <strong>{group.listNames.join(', ')}</strong>
                        </>
                      )}
                    </span>
                    <div className="invite-actions">
                      <button
                        type="button"
                        onClick={() => handleAcceptInvite(inviteIds)}
                        disabled={isLoading || isOffline}
                      >
                        {isLoading ? 'Αποδοχή...' : 'Αποδοχή'}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => handleRejectInvite(inviteIds)}
                        disabled={isLoading || isOffline}
                      >
                        Απόρριψη
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : null}


{isMobile && mobileView === 'search' ? (
  <>
    <div className="main-fixed-header mobile-search-fixed-header">
      <div className="mobile-search-screen">
        <div className="task-search-box mobile-search-box">
          <div className="task-search-wrapper">
            <input
              type="text"
              className="task-search-input mobile-search-input"
              placeholder="Αναζήτηση"
              value={taskSearch}
              onChange={(e) => setTaskSearch(e.target.value)}
              autoFocus
            />
            {taskSearch.trim() !== '' && (
              <button
                className="task-search-clear"
                type="button"
                onClick={() => setTaskSearch('')}
                title="Καθαρισμός αναζήτησης"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        <div className="mobile-search-header-text">
          Πληκτρολογήστε για αναζήτηση στις Εργασίες.
        </div>
      </div>
    </div>

    <div className="main-scroll-area mobile-search-results">
  {taskSearch.trim() === '' ? null : visibleTasks.length === 0 ? (
    <div className="mobile-search-empty-state">
      Δεν βρέθηκαν εργασίες.
    </div>
  ) : (
    <div className="task-container">
      {visibleTasks.map((task) => (
 <SortableTaskItem
  key={`search-task-${task.id}`}
  task={task}
  isActive={activeTask?.id === task.id}
  isSelected={selectedTaskIdSet.has(task.id)}
  isOffline={isOffline}
  isSearchMode={true}
  isTouchDevice={isTouchDevice}
  onClick={(event) => handleTaskClick(task, event)}
  onContextMenu={(event) => handleTaskRightClick(event, task)}
  onToggleCompleted={handleToggleCompleted}
  onToggleStore={handleToggleStore}
  onToggleSkroutz={handleToggleSkroutz}
  onToggleWeighing={handleToggleWeighing}
  onDeleteSwipe={handleDeleteOneTask}
  onMobileLongPress={handleTaskLongPress}
/>
      ))}
    </div>
  )}
</div>
  </>
) : selectedList ? (
  <>

    <div className="main-fixed-header">
<div
  className="main-header"
  style={{ paddingLeft: isMobile && mobileView !== 'lists' ? '10px' : '0px' }}
>
        {editingListName ? (
          <input
            className="list-title-input"
            value={editingListValue}
            onChange={(e) => setEditingListValue(e.target.value)}
            onBlur={async () => {
              await handleRenameList(selectedList, editingListValue)
              setEditingListName(false)
            }}
            onKeyDown={async (e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                await handleRenameList(selectedList, editingListValue)
                setEditingListName(false)
              }
              if (e.key === 'Escape') {
                setEditingListName(false)
                setEditingListValue(selectedList.name)
              }
            }}
            onFocus={(e) => e.target.select()}
            autoFocus
          />
                ) : (
          <div className={`main-title-row${isSheetList ? ' sheet-title-row' : ''}`}>
  <div className="main-title-text-block">
  <h1
  className="editable-title"
  onClick={() => {
    if (selectedList.owner_user_id !== session?.user?.id) return

    setEditingListValue(selectedList.name)

    if (isMobile) {
      setIsMobileListNameModalOpen(true)
      return
    }

    setEditingListName(true)
  }}
  title={
    selectedList.owner_user_id === session?.user?.id
      ? 'Κλικ για μετονομασία'
      : 'Κοινόχρηστη λίστα'
  }
>
  {selectedList.name}
</h1>

  {!isSheetList && currentSortMode !== 'manual' && (
    <button
      type="button"
      className="list-sort-summary"
      onClick={() =>
        updateCurrentListSort({
          direction: currentSortDirection === 'asc' ? 'desc' : 'asc',
        })
      }
    >
      {currentSortMode === 'created' &&
        `Ταξινόμηση με σειρά καταχώρησης ${currentSortDirection === 'asc' ? '↑' : '↓'}`}

      {currentSortMode === 'alpha' &&
        `Ταξινόμηση αλφαβητικά ${currentSortDirection === 'asc' ? '↑' : '↓'}`}
    </button>
  )}

</div>

{isMobile && !isSheetList && (
  <div className="task-actions-menu-wrap">
    <button
      type="button"
      className="task-actions-trigger"
      onClick={() => {
        setIsTaskActionsMenuOpen((prev) => {
          const next = !prev
          if (!next) {
            setIsMobileTaskMoveMenuOpen(false)
          }
          return next
        })
      }}
      aria-label="Ενέργειες εργασιών"
      aria-expanded={isTaskActionsMenuOpen}
    >
      ⋮
    </button>

    {isTaskActionsMenuOpen && (
  <div className="task-actions-dropdown">
    {isMobileTaskMoveMenuOpen ? (
      <div className="task-actions-section">
        <button
          type="button"
          className="task-actions-menu-button"
          onClick={() => {
            setIsMobileTaskMoveMenuOpen(false)
          }}
        >
          ← Πίσω
        </button>

        <div className="task-actions-submenu">
          {lists
            .filter((list) => String(list.id) !== String(selectedList?.id) && sameListViewMode(selectedList?.id, list.id))
            .map((list) => (
              <button
                key={list.id}
                type="button"
                className="task-actions-menu-button"
                onClick={async () => {
                  await handleMoveSelectedTasksToList(list)
                  setIsMobileTaskMoveMenuOpen(false)
                  setIsTaskActionsMenuOpen(false)
                }}
              >
                {list.name}
              </button>
            ))}
        </div>
      </div>
    ) : (
      <>
        {selectedTasks.length > 0 && (
          <div className="task-actions-section">
            <button
              type="button"
              className="task-actions-menu-button"
              onClick={() => {
                setIsMobileTaskMoveMenuOpen(true)
              }}
            >
              Μετακίνηση σε Λίστα
            </button>
          </div>
        )}

{canBulkComplete && (
  <div className="task-actions-section">
    <button
      type="button"
      className="task-actions-menu-button"
      onClick={async () => {
        await handleCompleteSelectedTasks()
      }}
    >
      Ολοκλήρωση {selectedTasks.length} εργασιών
    </button>
  </div>
)}

{canBulkUncomplete && (
  <div className="task-actions-section">
    <button
      type="button"
      className="task-actions-menu-button"
      onClick={async () => {
        await handleUncompleteSelectedTasks()
      }}
    >
      Άρση Ολοκλήρωσης {selectedTasks.length} εργασιών
    </button>
  </div>
)}

<div className="task-actions-section">
  <button
    type="button"
    className="task-actions-menu-button"
    onClick={() => {
      setIsTaskActionsMenuOpen(false)
      setIsMobileSortMenuOpen(true)
    }}
  >
    Ταξινόμηση
  </button>
</div>

<div className="task-actions-section">
  <button
    type="button"
    className="task-actions-menu-button"
    onClick={() => {
      setIsTaskActionsMenuOpen(false)
      handleShareTasksAsImage()
    }}
  >
    Κοινοποίηση
  </button>
</div>

<div className="task-actions-section">
  <button
    type="button"
    className="task-actions-menu-button"
    onClick={() => {
      setIsTaskActionsMenuOpen(false)
      handlePrintTasks()
    }}
  >
    Εκτύπωση
  </button>
</div>

        {selectedTasks.length > 0 && (
          <div className="task-actions-section">
            <button
              type="button"
              className="task-actions-menu-button danger"
              onClick={async () => {
                await handleDeleteSelected()
                setIsMobileTaskMoveMenuOpen(false)
                setIsTaskActionsMenuOpen(false)
              }}
            >
              {selectedTasks.length === 1 ? 'Διαγραφή εργασίας' : 'Διαγραφή εργασιών'}
            </button>
          </div>
        )}
      </>
    )}
  </div>
)}
  </div>
)}

{isMobileSortMenuOpen && !isSheetList && (
  <div
    className="mobile-sort-popup-backdrop"
    onClick={() => setIsMobileSortMenuOpen(false)}
  >
    <div
      className="mobile-sort-popup"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mobile-sort-popup-title">Ταξινόμηση</div>

      <button
        type="button"
        className="task-actions-menu-button mobile-sort-option"
        onClick={() => {
          updateCurrentListSort({ mode: 'created' })
          setIsMobileSortMenuOpen(false)
        }}
      >
        <span>Σειρά καταχώρησης</span>
        <span className="mobile-sort-check">
          {currentSortMode === 'created' ? '✓' : ''}
        </span>
      </button>

      <button
        type="button"
        className="task-actions-menu-button mobile-sort-option"
        onClick={() => {
          updateCurrentListSort({ mode: 'alpha' })
          setIsMobileSortMenuOpen(false)
        }}
      >
        <span>Αλφαβητική</span>
        <span className="mobile-sort-check">
          {currentSortMode === 'alpha' ? '✓' : ''}
        </span>
      </button>

      <button
        type="button"
        className="task-actions-menu-button mobile-sort-option"
        onClick={() => {
          updateCurrentListSort({ mode: 'manual' })
          setIsMobileSortMenuOpen(false)
        }}
      >
        <span>Χειροκίνητη</span>
        <span className="mobile-sort-check">
          {currentSortMode === 'manual' ? '✓' : ''}
        </span>
      </button>
    </div>
  </div>
)}        
</div>
      )}

<div className="main-actions">
  {!isMobile && !isSheetList && (
    <div className="task-actions-menu-wrap desktop-task-actions-menu">
      <button
        type="button"
        className="task-actions-trigger"
        onClick={() => {
          setIsTaskActionsMenuOpen((prev) => !prev)
        }}
        aria-label="Ενέργειες λίστας"
        aria-expanded={isTaskActionsMenuOpen}
      >
        ⋮
      </button>

      {isTaskActionsMenuOpen && (
        <div className="task-actions-dropdown desktop-task-actions-dropdown">
          <div className="task-actions-section desktop-sort-host">
            <button
              type="button"
              className="task-actions-menu-button desktop-sort-button"
            >
              <span>Ταξινόμηση</span>
              <span className="submenu-arrow">›</span>
            </button>

            <div className="desktop-sort-submenu">
              <button
                type="button"
                className="task-actions-menu-button mobile-sort-option"
                onClick={() => {
                  updateCurrentListSort({ mode: 'created' })
                  setIsTaskActionsMenuOpen(false)
                }}
              >
                <span>Σειρά καταχώρησης</span>
                <span className="mobile-sort-check">
                  {currentSortMode === 'created' ? '✓' : ''}
                </span>
              </button>

              <button
                type="button"
                className="task-actions-menu-button mobile-sort-option"
                onClick={() => {
                  updateCurrentListSort({ mode: 'alpha' })
                  setIsTaskActionsMenuOpen(false)
                }}
              >
                <span>Αλφαβητική</span>
                <span className="mobile-sort-check">
                  {currentSortMode === 'alpha' ? '✓' : ''}
                </span>
              </button>

              <button
                type="button"
                className="task-actions-menu-button mobile-sort-option"
                onClick={() => {
                  updateCurrentListSort({ mode: 'manual' })
                  setIsTaskActionsMenuOpen(false)
                }}
              >
                <span>Χειροκίνητη</span>
                <span className="mobile-sort-check">
                  {currentSortMode === 'manual' ? '✓' : ''}
                </span>
              </button>
            </div>
          </div>

          <div className="task-actions-section">
            <button
              type="button"
              className="task-actions-menu-button"
              onClick={() => {
                setIsTaskActionsMenuOpen(false)
                handleShareTasksAsImage()
              }}
            >
              Κοινοποίηση
            </button>
          </div>

          <div className="task-actions-section">
            <button
              type="button"
              className="task-actions-menu-button"
              onClick={() => {
                setIsTaskActionsMenuOpen(false)
                handlePrintTasks()
              }}
            >
              Εκτύπωση
            </button>
          </div>
        </div>
      )}
    </div>
  )}
</div>
      </div>
    </div>

    <div className={`main-scroll-area${isSheetList ? ' sheet-main-scroll-area' : ''}`}>
      {loadingTasks ? (
  <div className="task-container">
    {[1, 2].map((item) => (
      <div className="skeleton-card" key={item}>
        <div className="skeleton-circle"></div>
        <div className="skeleton-text-group">
        <div className="skeleton-line full"></div>
</div>
      </div>
    ))}
  </div>
) : isSheetList ? (
  <SheetTaskTable
    key={selectedList.id}
    tasks={visibleTasks}
    listName={selectedList.name}
    completedSources={selectedListDetails?.sheet_role === 'completed' ? lists : null}
    ownerId={selectedList.owner_user_id}
    contacts={sheetContacts.contact}
    completionContacts={sheetContacts.completion}
    activeTaskId={activeTask?.id}
    isOffline={isOffline}
    onAdd={handleAddSheetRow}
    onSave={handleSaveSheetField}
    onImport={handleImportSheetRows}
    onExport={handleExportSheetWorkbook}
    onOpenTrash={TRASH_SHEET_ROLES.includes(selectedListDetails?.sheet_role)
      ? () => openTrash(selectedListDetails) : null}
    onCreateContact={handleCreateSheetContact}
    onRefreshContacts={() => fetchSheetContacts(selectedList.owner_user_id)}
    onConfirmNameChange={(message) => confirmAction(message, { requireNative: true })}
    onOpen={(task) => handleTaskClick(task, { shiftKey: false, ctrlKey: false, metaKey: false })}
    onDelete={handleDeleteOneTask}
    onToggle={handleToggleCompleted}
  />
) : visibleTasks.length === 0 ? (
        <p>
          {taskSearch.trim()
            ? 'Δεν βρέθηκε αυτό που ψάχνεις'
            : 'Δεν υπάρχουν εργασίες σε αυτή τη λίστα.'}
        </p>
      ) : (
        <SortableContext
          items={visibleTasks.map((task) => getTaskDndId(task.id))}
          strategy={verticalListSortingStrategy}
        >
          <div className="task-container">
            {visibleTasks.map((task, index) => {
  const previousTask = visibleTasks[index - 1]
  const shouldShowCompletedDivider =
    task.completed &&
    (index === 0 || !previousTask?.completed)

  return (
  <div key={`task-row-${task.id}`}>
      {shouldShowCompletedDivider && (
        <button
          type="button"
          className="completed-divider completed-divider-button"
          onClick={() => setShowCompletedTasks((prev) => !prev)}
        >
          <>
  <span className={`arrow ${showCompletedTasks ? 'open' : ''}`}>
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        d="M9 6l6 6-6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </span>
  Ολοκληρωμένες
</>
        </button>
      )}

      {(!task.completed || showCompletedTasks) && (
        <SortableTaskItem
  task={task}
  isActive={activeTask?.id === task.id}
  isSelected={selectedTaskIdSet.has(task.id)}
  isOffline={isOffline}
  isSearchMode={Boolean(taskSearch.trim())}
  isTouchDevice={isTouchDevice}
  onClick={(event) => handleTaskClick(task, event)}
  onContextMenu={(event) => handleTaskRightClick(event, task)}
  onToggleCompleted={handleToggleCompleted}
  onToggleStore={handleToggleStore}
  onToggleSkroutz={handleToggleSkroutz}
  onToggleWeighing={handleToggleWeighing}
  onDeleteSwipe={handleDeleteOneTask}
  onMobileLongPress={handleTaskLongPress}
/>
      )}
    </div>
  )
})}
          </div>
        </SortableContext>
      )}
    </div>

    {!isSheetList && <div className="add-task-form-bottom">
      <form className="add-task-form" onSubmit={handleAddTask}>
        <input
          type="text"
          placeholder="Γράψε νέα εργασία..."
          value={newTaskTitle}
          onChange={(e) => setNewTaskTitle(e.target.value)}
          onPaste={handleTaskPaste}
          className="task-input"
          disabled={isOffline}
        />
        <button type="submit" className="add-button" disabled={isOffline}>
           +
        </button>
      </form>
    </div>}
  </>
) : loadingLists ? (
  <div style={{ padding: 16 }}>
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
    <div className="skeleton" style={{ height: 20, marginBottom: 10 }} />
  </div>
) : (
  <p>Διάλεξε ή δημιούργησε μια λίστα.</p>
)}

        </div>

        {activeTask && !isMobile && (
          <div
            className="column-resizer right"
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setIsResizingDetails(true)
            }}
            title="Αλλαγή πλάτους δεξιάς στήλης"
          />
        )}

        <div
  className={`details-drawer ${activeTask ? 'open' : ''} ${
  isMobile
    ? `mobile-screen ${
        mobileDirection === 'forward' ? 'mobile-slide-forward' : 'mobile-slide-back'
      }`
    : ''
}`}

style={
  activeTask
    ? isMobile
      ? {
    display: mobileView === 'details' ? 'flex' : 'none',
    width: '100%',
    minWidth: '100%',
    height: '100%',
    minHeight: '100%',
  }
      : { width: `${detailsWidth}px`, minWidth: `${detailsWidth}px` }
    : isMobile
      ? { display: 'none' }
      : undefined
}
        >

{activeTask && (
  <>
    <div className="details-panel">
<div className="details-panel-header">
{!canRenameTaskTitle(activeTask) ? (
  <textarea
    className="details-task-title-input details-task-title-copyable"
    value={activeTask.title}
    readOnly
    rows={1}
    aria-label="Τίτλος εργασίας για αντιγραφή"
    onMouseDown={(e) => e.stopPropagation()}
    onTouchStart={(e) => e.stopPropagation()}
    onClick={(e) => e.stopPropagation()}
    onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }}
    onContextMenu={(e) => e.stopPropagation()}
    onFocus={(e) => autoResizeTextarea(e.target)}
    ref={(el) => { if (el) autoResizeTextarea(el) }}
    title={lists.find((list) => list.id === activeTask.list_id)?.view_mode === 'sheet'
      ? 'Ο τίτλος ενημερώνεται από τα πεδία της γραμμής.'
      : 'Επιλέξτε το κείμενο για αντιγραφή. Αλλαγή τίτλου μόνο από τον χρήστη eshop.'}
  />
) : !editingTaskTitle ? (
  isMobile ? (
    <div
      className="mobile-task-title-readonly"
      onMouseDown={(e) => {
        e.stopPropagation()
      }}
      onTouchStart={(e) => {
        e.stopPropagation()
      }}
      onClick={(e) => {
        e.stopPropagation()
        if (!canRenameTaskTitle(activeTask)) return
        setEditingTaskTitle(true)
        setEditingTaskValue(activeTask.title)
      }}
      title={canRenameTaskTitle(activeTask) ? 'Κλικ για μετονομασία' : 'Αλλαγή τίτλου μόνο από τον χρήστη eshop'}
    >
      {activeTask.title}
    </div>
  ) : (
    <div
      className="details-task-title-readonly-web"
      onMouseDown={(e) => {
        e.stopPropagation()
        if (!canRenameTaskTitle(activeTask)) return
        setEditingTaskTitle(true)
        setEditingTaskValue(activeTask.title)
      }}
      onClick={(e) => e.stopPropagation()}
      title={canRenameTaskTitle(activeTask) ? 'Κλικ για μετονομασία' : 'Αλλαγή τίτλου μόνο από τον χρήστη eshop'}
    >
      {activeTask.title}
    </div>
  )
) : isMobile ? (
  <div
    className="mobile-task-title-editor"
    contentEditable
    suppressContentEditableWarning
    onMouseDown={(e) => {
      e.stopPropagation()
    }}
    onClick={(e) => e.stopPropagation()}
    onInput={(e) => {
      setEditingTaskValue(e.currentTarget.textContent || '')
    }}
    onBlur={async (e) => {
      const nextValue = e.currentTarget.textContent || ''
      setEditingTaskValue(nextValue)
      await handleRenameTask(activeTask, nextValue)
    }}
    onKeyDown={async (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        const nextValue = e.currentTarget.textContent || ''
        setEditingTaskValue(nextValue)
        await handleRenameTask(activeTask, nextValue)
      }

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setEditingTaskTitle(false)
        setEditingTaskValue(activeTask.title)
      }
    }}
    ref={(el) => {
      if (!el) return

      if (document.activeElement !== el && el.textContent !== editingTaskValue) {
        el.textContent = editingTaskValue
      }
    }}
    title="Κλικ για μετονομασία"
  />
) : (
  <textarea
    className="details-task-title-input"
    value={editingTaskValue}
    readOnly={false}
    rows={1}
    onMouseDown={(e) => {
      e.stopPropagation()
    }}
    onClick={(e) => e.stopPropagation()}
    onFocus={(e) => {
      autoResizeTextarea(e.target)
    }}
    onInput={(e) => {
      setEditingTaskValue(e.target.value)
      autoResizeTextarea(e.target)
    }}
    onBlur={async (e) => {
      autoResizeTextarea(e.target)
      await handleRenameTask(activeTask, editingTaskValue)
    }}
    onKeyDown={async (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        await handleRenameTask(activeTask, editingTaskValue)
      }
      if (e.key === 'Escape') {
        e.stopPropagation()
        setEditingTaskTitle(false)
        setEditingTaskValue(activeTask.title)
      }
    }}
    ref={(el) => {
      if (el) autoResizeTextarea(el)
    }}
    title="Κλικ για μετονομασία"
  />
)}
{!isMobile && <button
  type="button"
  className="details-close"
  aria-label="Κλείσιμο σημειώσεων"
  title="Κλείσιμο σημειώσεων"
  onClick={() => {
    setActiveTask(null)
    setTaskNotes([])
    setNotesLoading(false)
    setSelectedTasks([])
    setSelectionAnchorId(null)
    setSelectedLists([])
    setListSelectionAnchorId(null)
    closeContextMenu()
    setEditingTaskTitle(false)
    setEditingNoteId(null)
    setEditingNoteValue('')
  }}
>×</button>}
      </div>

      <textarea
        className="note-input"
        placeholder="Γράψε σημείωση και πάτα Enter ή επίλεξε εικόνες για άμεση αποθήκευση..."
        value={newNoteText}
        rows={1}
        onChange={(e) => {
          setNewNoteText(e.target.value)
          autoResizeTextarea(e.target)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            handleAddNoteFromEnter()
          }
        }}
        onFocus={(e) => autoResizeTextarea(e.target)}
        ref={(el) => {
          if (el) autoResizeTextarea(el)
        }}
        disabled={isOffline || noteSubmitting || imagePreparing}
      />
      <div className="note-image-compose">
        <label className="note-image-attach">
          <input type="file" accept="image/*,.heic,.heif" multiple
            disabled={isOffline || noteSubmitting || imagePreparing
              || pendingNoteImages.length >= NOTE_IMAGE_MAX_COUNT}
            onChange={(event) => {
              const files = Array.from(event.target.files || [])
              event.target.value = ''
              if (files.length) void handleSelectNoteImages(files)
            }} />
          📎 Επισύναψη εικόνων
        </label>
        <span className="note-image-loading">Έως 20 εικόνες • αυτόματη αποθήκευση και σμίκρυνση στα 1600 px</span>
        {imagePreparing && <span className="note-image-loading">Προετοιμασία φωτογραφιών…</span>}
        {noteSubmitting && pendingNoteImages.length > 0 && <span className="note-image-loading">Αποθήκευση φωτογραφιών…</span>}
        {pendingNoteImages.length > 0 && <span className="note-image-loading">
          {pendingNoteImages.length}/{NOTE_IMAGE_MAX_COUNT} εικόνες
        </span>}
        {pendingNoteImages.length > 0 && <div className="note-image-gallery note-image-gallery-pending">
          {pendingNoteImages.map((file, index) => <div key={file.name + index} className="note-image-tile">
            {pendingNoteImageUrls[index] && <img className="note-image-pending"
              src={pendingNoteImageUrls[index]} alt={file.name || 'Προεπισκόπηση εικόνας'} />}
            <button type="button" className="note-image-remove-pending"
              onClick={() => setPendingNoteImages((prev) => prev.filter((_, position) => position !== index))}
              disabled={noteSubmitting || imagePreparing} aria-label="Αφαίρεση επιλεγμένης εικόνας">×</button>
          </div>)}
        </div>}
        {pendingNoteImages.length > 0 && noteImageError && !noteSubmitting && !imagePreparing
          && <button type="button" className="note-image-send" onClick={() => void handleAddNoteFromEnter()}
            disabled={isOffline}>Επανάληψη αποθήκευσης</button>}
      </div>
      {noteImageError && <p className="note-image-error" role="alert">{noteImageError}</p>}

<div className="notes-list">
  {notesLoading ? (
  <div className="skeleton-block">
    <div className="skeleton-note">
      <div className="skeleton-line full"></div>
    </div>
    <div className="skeleton-note">
      <div className="skeleton-line medium"></div>
    </div>
    <div className="skeleton-note">
      <div className="skeleton-line short"></div>
    </div>
  </div>
) : taskNotes.length === 0 ? (
    notesLoadError ? (
      <button type="button" onClick={() => fetchNotes(activeTask.id, false, true)}>
        Δεν φορτώθηκαν οι σημειώσεις. Πάτησε για νέα προσπάθεια.
      </button>
    ) : <p className="notes-empty">Δεν υπάρχουν σημειώσεις ακόμη.</p>
  ) : (
    taskNotes.map((note) => (
      <SwipeableNoteItem
        note={note}
        isOffline={isOffline}
        isMobile={isMobile}
        isTouchDevice={isTouchDevice}
        isEditing={editingNoteId === note.id}
        editingValue={editingNoteValue}
        onStartEdit={(selectedNote) => {
          if (editingNoteId !== selectedNote.id) {
            setEditingNoteId(selectedNote.id)
            setEditingNoteValue(selectedNote.content)
          }
        }}
        onContextMenu={handleNoteRightClick}
        onToggleCompleted={handleToggleNoteCompleted}
        onChangeEditingValue={setEditingNoteValue}
        onCommitInlineEdit={handleInlineRenameNote}
        onCancelInlineEdit={clearEditingNoteIfStillSame}
        onDeleteSwipe={handleDeleteNote}
        onAttachImage={handleAttachNoteImage}
        onRemoveImage={handleRemoveNoteImage}
        onDownloadAllImages={handleDownloadNoteImages}
        onOpenImage={setOpenNoteImageUrl}
        imageUploading={uploadingNoteId === note.id}
        imageDownloading={downloadingNoteId === note.id}
      />
    ))
  )}
</div>
{openNoteImageUrl && <div className="note-image-lightbox" role="presentation"
  onClick={() => setOpenNoteImageUrl('')}>
  <button type="button" className="note-image-lightbox-close" aria-label="Κλείσιμο εικόνας"
    onClick={() => setOpenNoteImageUrl('')}>×</button>
  <img src={openNoteImageUrl} alt="Εικόνα σημείωσης σε πλήρες μέγεθος"
    onClick={(event) => event.stopPropagation()} />
</div>}
    </div>

<div className="details-bottom-area">

  <div className="task-updated-box">
    <div className="task-updated-left">
      <span className="task-updated-label">Τελευταία αλλαγή</span>
      <span className="task-updated-value">
        {formatDateTime(activeTask.updated_at)}
        {lastEditorEmail ? ` • από ${lastEditorEmail}` : ''}
      </span>
    </div>

    <span className="details-task-timer">
      Χρόνος Ολοκλήρωσης: {formatTaskTimer(getTaskTimerSeconds(activeTask))}
    </span>
  </div>
</div>
  </>
)}
        </div>

        {contextMenu && contextMenu.type === 'task' && (
          <div
            ref={contextMenuRef}
            className="context-menu"
            style={getContextMenuPosition()}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="has-submenu submenu-host"
              onMouseEnter={() => setMoveMenuOpen(true)}
              onMouseLeave={() => setMoveMenuOpen(false)}
            >
              <button className="context-menu-item">
                <span>Μετακίνηση σε λίστα</span>
                <span className="submenu-arrow">▶</span>
              </button>

              {moveMenuOpen && (
                <div
                  className="submenu submenu-fullscreen submenu-large"
                  style={getFullscreenSubmenuPosition()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {lists
                    .filter((list) => list.id !== contextMenu.task.list_id && sameListViewMode(contextMenu.task.list_id, list.id))
                    .map((list) => (
                      <button
                        key={list.id}
                        className="context-menu-item submenu-list-item"
                        onClick={() => handleMoveTaskToList(contextMenu.task, list)}
                      >
                        <span>{list.name}</span>
                        {(incompleteCountByList[list.id] || 0) > 0 && (
                          <span className="submenu-list-count">
                            {incompleteCountByList[list.id] || 0}
                          </span>
                        )}
                      </button>
                    ))}
                </div>
              )}
            </div>

            <button
              className="context-menu-item"
              disabled={!canRenameTaskTitle(contextMenu.task)}
              title={canRenameTaskTitle(contextMenu.task) ? undefined : 'Αλλαγή τίτλου μόνο από τον χρήστη eshop'}
              onClick={async () => {
                closeContextMenu()
                const nextTitle = window.prompt('Νέο όνομα εργασίας', contextMenu.task.title)
                if (nextTitle !== null) {
                  await handleRenameTask(contextMenu.task, nextTitle)
                }
              }}
            >
              Μετονομασία εργασίας
            </button>

            <button
              className="context-menu-item danger"
              onClick={() => handleDeleteOneTask(contextMenu.task.id)}
            >
              Διαγραφή εργασίας
            </button>
          </div>
        )}

        {contextMenu && contextMenu.type === 'task_multi' && (
          <div
            ref={contextMenuRef}
            className="context-menu"
            style={getContextMenuPosition()}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="has-submenu submenu-host"
              onMouseEnter={() => setMultiMoveMenuOpen(true)}
              onMouseLeave={() => setMultiMoveMenuOpen(false)}
            >
              <button className="context-menu-item">
                <span>Μετακίνηση σε λίστα</span>
                <span className="submenu-arrow">▶</span>
              </button>

              {multiMoveMenuOpen && (
                <div
                  className="submenu submenu-fullscreen submenu-large"
                  style={getFullscreenSubmenuPosition()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {lists.filter((list) => selectedTasks.every((id) => {
                    const task = allTasks.find((item) => item.id === id)
                    return task && sameListViewMode(task.list_id, list.id)
                  })).map((list) => (
                    <button
                      key={list.id}
                      className="context-menu-item submenu-list-item"
                      onClick={() => handleMoveSelectedTasksToList(list)}
                    >
                      <span>{list.name}</span>
                      {(incompleteCountByList[list.id] || 0) > 0 && (
                        <span className="submenu-list-count">
                          {incompleteCountByList[list.id] || 0}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
{canBulkComplete && (
  <button
    className="context-menu-item"
    onClick={handleCompleteSelectedTasks}
  >
    Ολοκλήρωση {selectedTasks.length} εργασιών
  </button>
)}
{canBulkUncomplete && (
  <button
    className="context-menu-item"
    onClick={handleUncompleteSelectedTasks}
  >
    Άρση Ολοκλήρωσης {selectedTasks.length} εργασιών
  </button>
)}
            <button className="context-menu-item danger" onClick={handleDeleteSelected}>
              {selectedTasks.length === 1 ? 'Διαγραφή εργασίας' : 'Διαγραφή εργασιών'}
            </button>
          </div>
        )}

        {contextMenu && contextMenu.type === 'list' && (
  <div
    className="context-menu"
    style={getContextMenuPosition()}
    onClick={(e) => e.stopPropagation()}
  >
    <button
      className="context-menu-item"
      onClick={() => openShareModal(contextMenu.list)}
    >
      Κοινή χρήση
    </button>

    {contextMenu.list.owner_user_id === session?.user?.id ? (
      <>
        <button
          className="context-menu-item"
          onClick={async () => {
            closeContextMenu()
            const nextName = window.prompt('Νέο όνομα λίστας', contextMenu.list.name)
            if (nextName !== null) {
              await handleRenameList(contextMenu.list, nextName)
            }
          }}
        >
          Μετονομασία λίστας
        </button>

        <button
          className="context-menu-item danger"
          onClick={() => handleDeleteList(contextMenu.list)}
        >
          Διαγραφή λίστας
        </button>
      </>
    ) : (
      <button
        className="context-menu-item danger"
        onClick={() => handleLeaveList(contextMenu.list)}
      >
        Αποχώρηση από τη λίστα
      </button>
    )}
  </div>
)}

        {contextMenu && contextMenu.type === 'list_multi' && (
          <div
            className="context-menu"
            style={getContextMenuPosition()}
            onClick={(e) => e.stopPropagation()}
          >
            {contextMenu.canBulkManage ? (
              <>
                <button
                  className="context-menu-item"
                  onClick={() => openMultiShareModal(contextMenu.lists)}
                >
                  Κοινή χρήση λιστών
                </button>

                <button
                  className="context-menu-item danger"
                  onClick={() => handleDeleteSelectedLists(contextMenu.lists)}
                >
                  Διαγραφή λιστών
                </button>
              </>
            ) : contextMenu.canBulkLeave ? (
              <button
                className="context-menu-item danger"
                onClick={() => handleLeaveSelectedLists(contextMenu.lists)}
              >
                Αποχώρηση από λίστες
              </button>
            ) : (
              <div className="context-menu-item" style={{ cursor: 'default', opacity: 0.7 }}>
                Η μαζική διαχείριση είναι διαθέσιμη μόνο όταν όλες οι επιλεγμένες λίστες είναι είτε δικές σου είτε κοινόχρηστες προς εσένα.
              </div>
            )}
          </div>
        )}

        {contextMenu && contextMenu.type === 'note' && (
          <div
            className="context-menu"
            style={getContextMenuPosition()}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              className="context-menu-item"
              onClick={async () => {
                closeContextMenu()
                setTimeout(async () => {
                  const nextContent = window.prompt(
                    'Νέο κείμενο σημείωσης',
                    contextMenu.note.content
                  )
                  if (nextContent !== null) {
                    await handleRenameNote(contextMenu.note, nextContent)
                  }
                }, 10)
              }}
            >
              Μετονομασία σημείωσης
            </button>

            <button
              className="context-menu-item danger"
              onClick={() => handleDeleteNote(contextMenu.note.id)}
            >
              Διαγραφή
            </button>
          </div>
        )}
      </div>

      {shareModalList && (
        <div
          onClick={closeShareModal}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.35)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
            zIndex: 9999,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '480px',
              background: 'var(--panel)',
              border: '1px solid var(--border)',
              borderRadius: '14px',
              boxShadow: 'var(--shadow)',
              padding: '18px',
              color: 'var(--text)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                marginBottom: '14px',
              }}
            >
              <div>
                <div style={{ fontSize: '16px', fontWeight: 700 }}>
                  {shareModalList.isMulti ? 'Κοινή χρήση λιστών' : 'Κοινή χρήση λίστας'}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--text-soft)', marginTop: '4px' }}>
                  {shareModalList.isMulti
                    ? (shareModalList.displayNames || []).join(', ')
                    : shareModalList.name}
                </div>
              </div>

              <button className="details-close" onClick={closeShareModal}>
                ✕
              </button>
            </div>

            {shareModalList.owner_user_id === session?.user?.id ? (
              <form
                onSubmit={handleInviteToList}
                style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}
              >
                <input
                  type="email"
                  placeholder={shareModalList.isMulti ? 'Email χρήστη για invite σε όλες τις επιλεγμένες λίστες...' : 'Email χρήστη για invite...'}
                  value={shareEmail}
                  onChange={(e) => setShareEmail(e.target.value)}
                  className="task-input"
                  disabled={shareSubmitting || isOffline}
                />

                <button
                  type="submit"
                  className="add-button"
                  disabled={shareSubmitting || isOffline}
                >
                  {shareSubmitting ? 'Αποστολή...' : 'Αποστολή invite'}
                </button>
              </form>
            ) : (
              <div
                style={{
                  fontSize: '12px',
                  color: 'var(--text-soft)',
                  lineHeight: 1.5,
                }}
              >
                Μπορείς να δεις ποιος είναι ο ιδιοκτήτης και ποιοι έχουν πρόσβαση στη λίστα.
              </div>
            )}

            {shareError && (
              <div
                style={{
                  marginTop: '10px',
                  color: 'var(--red)',
                  fontSize: '12px',
                  lineHeight: 1.4,
                }}
              >
                {shareError}
              </div>
            )}

            {shareMessage && (
              <div
                style={{
                  marginTop: '10px',
                  color: 'var(--green)',
                  fontSize: '12px',
                  lineHeight: 1.4,
                }}
              >
                {shareMessage}
              </div>
            )}

            {!shareModalList.isMulti && (
              <>
                <div
                  style={{
                    marginTop: '16px',
                    paddingTop: '12px',
                    borderTop: '1px solid var(--border)',
                  }}
                >
                  <div
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      marginBottom: '8px',
                    }}
                  >
                    Ιδιοκτήτης
                  </div>

                  <div
                    style={{
                      padding: '10px 12px',
                      border: '1px solid var(--border)',
                      borderRadius: '10px',
                      background: 'var(--panel-soft)',
                      fontSize: '12px',
                    }}
                  >
                    {shareOwnerEmail || '—'}
                  </div>
                </div>

                <div
                  style={{
                    marginTop: '16px',
                    paddingTop: '12px',
                    borderTop: '1px solid var(--border)',
                  }}
                >
                  <div
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      marginBottom: '8px',
                    }}
                  >
                    Διαμοιραζόμενοι χρήστες
                  </div>

                  {shareLoading ? (
                    <div style={{ fontSize: '12px', color: 'var(--text-soft)' }}>Φόρτωση...</div>
                  ) : shareMembers.length === 0 ? (
                    <div style={{ fontSize: '12px', color: 'var(--text-soft)' }}>
                      Δεν υπάρχουν ακόμη διαμοιραζόμενοι χρήστες.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {shareMembers.map((member) => (
                        <div
                          key={member.user_id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '10px',
                            padding: '10px 12px',
                            border: '1px solid var(--border)',
                            borderRadius: '10px',
                            background: 'var(--panel-soft)',
                            fontSize: '12px',
                          }}
                        >
                          <div
                            style={{
                              minWidth: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '4px',
                              flex: 1,
                            }}
                          >
                            <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{member.email}</span>
                            <span
                              style={{
                                fontSize: '11px',
                                color: 'var(--text-soft)',
                              }}
                            >
                              {member.role}
                            </span>
                          </div>

                          {shareModalList.owner_user_id === session?.user?.id && (
                            <button
                              type="button"
                              className="theme-toggle"
                              onClick={() => handleRemoveSharedUser(member)}
                              disabled={shareRemovingUserId === member.user_id || isOffline}
                              style={{
                                flexShrink: 0,
                                padding: '6px 10px',
                              }}
                            >
                              {shareRemovingUserId === member.user_id ? 'Αφαίρεση...' : 'Αφαίρεση'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

            <DragOverlay zIndex={9999}>
        {activeDraggedTask ? (
          <div
            className={`task-item ${
  activeDraggedTask.needs_weighing ? 'task-weighing-active' : ''
} ${isMobile ? 'mobile-drag-overlay' : ''}`}
            style={{
              pointerEvents: 'none',
              boxShadow: 'var(--shadow)',
              opacity: 0.98,
              transform: isMobile ? 'scale(1.03)' : 'scale(1)',
            }}
          >
                                    <span
              className={`round-checkbox task-select-indicator ${activeDraggedTask.completed ? 'is-completed' : ''} ${
                isMobile && selectedTasks.some((id) => String(id) === String(activeDraggedTask.id))
                  ? 'is-selected'
                  : ''
              }`}
              aria-hidden="true"
            />

            <div className="task-text-block">
              <span className={`task-title ${activeDraggedTask.completed ? 'completed' : ''}`}>
                {activeDraggedTask.title}
              </span>

              {(noteCountsByTask[activeDraggedTask.id] || 0) > 0 && (
                <span className="task-notes-count">
                  <img src="/note.png" className="task-notes-icon" alt="" />
                  <span>{noteCountsByTask[activeDraggedTask.id] || 0}</span>
                </span>
              )}
            </div>

            <div className="task-flag-row">
  <button
    type="button"
    className={`weight-toggle store-toggle ${activeDraggedTask.is_store ? 'on' : ''}`}
    aria-hidden="true"
    tabIndex={-1}
  >
    <img src="/store.png" alt="Κατάστημα" className="flag-icon" />
  </button>

  <button
    type="button"
    className={`weight-toggle skroutz-toggle ${activeDraggedTask.is_skroutz ? 'on' : ''}`}
    aria-hidden="true"
    tabIndex={-1}
  >
    <img src="/skroutz.png" alt="Skroutz" className="flag-icon" />
  </button>

  <button
    type="button"
    className={`weight-toggle weighing-toggle ${activeDraggedTask.needs_weighing ? 'on' : ''}`}
    aria-hidden="true"
    tabIndex={-1}
  >
    <img src="/scale.png" alt="Ογκομέτρηση" className="flag-icon" />
  </button>
</div>
          </div>
        ) : activeDraggedList ? (
          <div
  className={`list-button ${isMobile ? 'mobile-drag-overlay' : ''}`}
  style={{
    pointerEvents: 'none',
    boxShadow: 'var(--shadow)',
    opacity: 0.98,
    transform: isMobile ? 'scale(1.03)' : 'scale(1)',
  }}
>
            <span className="list-button-left">
              <span className="list-grip">≡</span>
              <span className="list-name-text">{activeDraggedList.name}</span>
            </span>

            <div className="list-count-group">
              {(incompleteCountByList[activeDraggedList.id] || 0) > 0 && (
                <span className="list-count-badge incomplete">
                  {incompleteCountByList[activeDraggedList.id] || 0}
                </span>
              )}

              {(completedCountByList[activeDraggedList.id] || 0) > 0 && (
                <span className="list-count-badge completed">
                  {completedCountByList[activeDraggedList.id] || 0}
                </span>
              )}
            </div>
          </div>
        ) : null}
      </DragOverlay>
      </DndContext>
    </>
  )
}

export default App
