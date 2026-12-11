export const NOTE_IMAGE_BUCKET = 'task-note-images'
export const NOTE_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const NOTE_IMAGE_MAX_COUNT = 20
export const NOTE_IMAGE_MAX_DIMENSION = 1600

const extensions = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export function validateNoteImage(file) {
  if (!file || !Object.hasOwn(extensions, file.type)) {
    return 'Επίλεξε εικόνα JPG, PNG, WebP ή GIF.'
  }
  if (!file.size || file.size > NOTE_IMAGE_MAX_BYTES) {
    return 'Η εικόνα πρέπει να είναι έως 5 MB.'
  }
  return null
}

export function createNoteImagePath(taskId, file, uuid = crypto.randomUUID()) {
  const error = validateNoteImage(file)
  if (error) throw new Error(error)
  if (!/^\d+$/.test(String(taskId))) throw new Error('Μη έγκυρη εργασία.')
  return `${taskId}/${uuid}.${extensions[file.type]}`
}

export function getNoteImagePaths(note) {
  return [
    ...(note?.image_path ? [note.image_path] : []),
    ...(Array.isArray(note?.image_paths) ? note.image_paths : []),
  ]
}
