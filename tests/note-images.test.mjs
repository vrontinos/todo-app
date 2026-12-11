import test from 'node:test'
import assert from 'node:assert/strict'
import { NOTE_IMAGE_MAX_BYTES, validateNoteImage, createNoteImagePath } from '../src/noteImageRules.js'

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
