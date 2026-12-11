import { supabase } from './supabaseClient'
import { NOTE_IMAGE_BUCKET, validateNoteImage, createNoteImagePath } from './noteImageRules'
export { NOTE_IMAGE_BUCKET, validateNoteImage } from './noteImageRules'
export { prepareNoteImage } from './noteImageProcessing'

export async function uploadNoteImage(taskId, file) {
  const validationError = validateNoteImage(file)
  if (validationError) throw new Error(validationError)

  const path = createNoteImagePath(taskId, file)
  const { error } = await supabase.storage.from(NOTE_IMAGE_BUCKET).upload(path, file, {
    contentType: file.type,
    upsert: false,
  })
  if (error) throw error
  return path
}

export async function removeAbandonedNoteImage(path) {
  if (!path) return
  const { error } = await supabase.storage.from(NOTE_IMAGE_BUCKET).remove([path])
  if (error) console.error('Αποτυχία άμεσου καθαρισμού εικόνας:', error)
  // The periodic worker also finds unreferenced uploads, including interrupted requests.
}

export function requestNoteImageCleanup() {
  void supabase.functions.invoke('cleanup-note-images', { body: {} }).then(({ error }) => {
    if (error) console.error('Ο προγραμματισμένος καθαρισμός εικόνων θα δοκιμάσει ξανά:', error)
  }).catch((error) => console.error('Αποτυχία άμεσου καθαρισμού εικόνων:', error))
}
