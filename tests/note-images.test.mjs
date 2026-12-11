import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NOTE_IMAGE_MAX_BYTES, NOTE_IMAGE_MAX_COUNT, NOTE_IMAGE_MAX_DIMENSION,
  validateNoteImage, createNoteImagePath, getNoteImagePaths,
} from '../src/noteImageRules.js'
import { prepareNoteImage } from '../src/noteImageProcessing.js'

test('note images accept only bounded browser-safe raster formats', () => {
  for (const type of ['image/jpeg', 'image/png', 'image/webp', 'image/gif']) {
    assert.equal(validateNoteImage({ type, size: NOTE_IMAGE_MAX_BYTES }), null)
  }
  assert.match(validateNoteImage({ type: 'image/svg+xml', size: 100 }), /JPG/)
  assert.match(validateNoteImage({ type: 'image/png', size: NOTE_IMAGE_MAX_BYTES + 1 }), /5 MB/)
  assert.match(validateNoteImage({ type: 'image/png', size: 0 }), /5 MB/)
})

test('uploaded paths are scoped to a task and use a generated filename', () => {
  const uuid = '3ea5df2e-d116-4b79-8177-2c2d3773193f'
  assert.equal(createNoteImagePath(42, { type: 'image/jpeg', size: 100 }, uuid), `42/${uuid}.jpg`)
  assert.throws(() => createNoteImagePath('../42', { type: 'image/png', size: 100 }, uuid))
})

test('older single-image notes and new galleries share their primary image', () => {
  assert.deepEqual(getNoteImagePaths({ image_path: '1/a.jpg' }), ['1/a.jpg'])
  assert.deepEqual(getNoteImagePaths({ image_path: '1/a.jpg', image_paths: ['1/b.jpg', '1/c.jpg'] }),
    ['1/a.jpg', '1/b.jpg', '1/c.jpg'])
  assert.deepEqual(getNoteImagePaths({ image_path: null, image_paths: [] }), [])
  assert.equal(NOTE_IMAGE_MAX_COUNT, 20)
  assert.equal(NOTE_IMAGE_MAX_DIMENSION, 1600)
})

test('SVG and non-photo files are rejected before reaching the browser decoder', async () => {
  await assert.rejects(prepareNoteImage({ name: 'script.svg', type: 'image/svg+xml', size: 100 }), /Επίλεξε φωτογραφία/)
  await assert.rejects(prepareNoteImage({ name: 'document.pdf', type: 'application/pdf', size: 100 }), /Επίλεξε φωτογραφία/)
})
