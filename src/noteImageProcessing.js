import { NOTE_IMAGE_MAX_BYTES, NOTE_IMAGE_MAX_DIMENSION } from './noteImageRules.js'

const isHeic = (file) => /^image\/hei[cf]$/i.test(file.type)
  || /\.(heic|heif)$/i.test(file.name || '')

function isPhotoFile(file) {
  if (!file?.size) return false
  if (isHeic(file)) return true
  if (file.type === 'image/svg+xml') return false
  return file.type.startsWith('image/')
    || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name || '')
}

async function loadBitmap(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
    } catch { /* Older WebViews may need an HTMLImageElement. */ }
  }

  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    let ready
    if (typeof image.decode === 'function') {
      image.src = url
      ready = image.decode()
    } else {
      ready = new Promise((resolve, reject) => {
        image.onload = resolve
        image.onerror = reject
        image.src = url
      })
    }
    await ready
    return {
      image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Δεν μπόρεσα να συμπιέσω τη φωτογραφία.')), type, quality)
  })
}

// All saved camera photos fit the private 5 MB bucket and a 1600 px bounding box.
// Small animated GIFs stay untouched so existing animation support remains intact.
export async function prepareNoteImage(file) {
  if (!isPhotoFile(file)) throw new Error('Επίλεξε φωτογραφία JPG, PNG, WebP, GIF, AVIF ή HEIC.')

  let source = file
  if (isHeic(file)) {
    try {
      const { heicTo } = await import('heic-to')
      source = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.88 })
      if (Array.isArray(source)) source = source[0]
    } catch {
      throw new Error('Δεν μπόρεσα να ανοίξω τη φωτογραφία HEIC σε αυτή τη συσκευή.')
    }
  }

  let decoded
  try {
    decoded = await loadBitmap(source)
  } catch {
    throw new Error('Δεν μπόρεσα να ανοίξω αυτή τη φωτογραφία. Δοκίμασε JPG ή PNG.')
  }

  try {
    if (!decoded.width || !decoded.height) throw new Error('Η φωτογραφία δεν έχει έγκυρες διαστάσεις.')
    if (file.type === 'image/gif' && file.size <= NOTE_IMAGE_MAX_BYTES
        && Math.max(decoded.width, decoded.height) <= NOTE_IMAGE_MAX_DIMENSION) return file

    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Δεν υποστηρίζεται η προετοιμασία φωτογραφιών σε αυτή τη συσκευή.')

    const maxSide = Math.max(decoded.width, decoded.height)
    let scale = Math.min(1, NOTE_IMAGE_MAX_DIMENSION / maxSide)
    const prefersTransparency = ['image/png', 'image/webp', 'image/avif'].includes(file.type)
    const types = prefersTransparency ? ['image/webp', 'image/jpeg'] : ['image/jpeg']

    for (let attempt = 0; attempt < 4; attempt += 1) {
      canvas.width = Math.max(1, Math.round(decoded.width * scale))
      canvas.height = Math.max(1, Math.round(decoded.height * scale))

      for (const type of types) {
        context.clearRect(0, 0, canvas.width, canvas.height)
        if (type === 'image/jpeg') {
          context.fillStyle = '#ffffff'
          context.fillRect(0, 0, canvas.width, canvas.height)
        }
        context.drawImage(decoded.image, 0, 0, canvas.width, canvas.height)

        for (const quality of [0.85, 0.72, 0.55]) {
          const blob = await canvasBlob(canvas, type, quality)
          if (blob.type !== type || blob.size > NOTE_IMAGE_MAX_BYTES) continue
          const name = (file.name || 'photo').replace(/\.[^.]+$/, '')
          return new File([blob], `${name}.${type === 'image/webp' ? 'webp' : 'jpg'}`, { type })
        }
      }
      scale *= 0.75
    }
    throw new Error('Η φωτογραφία παραμένει πολύ μεγάλη μετά τη συμπίεση.')
  } finally {
    decoded.close()
  }
}
