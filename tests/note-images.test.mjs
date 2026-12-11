import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NOTE_IMAGE_MAX_BYTES, NOTE_IMAGE_MAX_COUNT, NOTE_IMAGE_MAX_DIMENSION,
  validateNoteImage, createNoteImagePath, getNoteImagePaths,
} from '../src/noteImageRules.js'
import { prepareNoteImage } from '../src/noteImageProcessing.js'
import { createNoteImagesArchive } from '../src/noteImageArchive.js'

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

test('download all creates one ZIP with every image in note order', async () => {
  const paths = ['42/first.jpg', '42/second.webp', '42/third.png']
  const contents = ['JPEG image', 'WEBP image', 'PNG image']
  const requested = []
  const archive = await createNoteImagesArchive(paths, async (path) => {
    requested.push(path)
    return new Blob([contents[paths.indexOf(path)]])
  })

  const zip = Buffer.from(await archive.arrayBuffer())
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(end > 0)
  assert.equal(zip.readUInt16LE(end + 10), paths.length)
  assert.deepEqual(requested, paths)

  let entry = zip.readUInt32LE(end + 16)
  for (const [index, content] of contents.entries()) {
    assert.equal(zip.readUInt32LE(entry), 0x02014b50)
    assert.equal(zip.readUInt16LE(entry + 10), 0) // Stored image bytes, no second compression.
    const nameLength = zip.readUInt16LE(entry + 28)
    const extraLength = zip.readUInt16LE(entry + 30)
    const commentLength = zip.readUInt16LE(entry + 32)
    const name = zip.subarray(entry + 46, entry + 46 + nameLength).toString()
    assert.equal(name, `image-${String(index + 1).padStart(2, '0')}.${paths[index].split('.').at(-1)}`)

    const local = zip.readUInt32LE(entry + 42)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const size = zip.readUInt32LE(entry + 20)
    assert.equal(zip.subarray(start, start + size).toString(), content)
    entry += 46 + nameLength + extraLength + commentLength
  }
})

test('download all fails without offering a partial ZIP when an image is unavailable', async () => {
  await assert.rejects(createNoteImagesArchive(['42/first.jpg', '42/missing.jpg'], async (path) => {
    if (path.includes('missing')) throw new Error('Storage unavailable')
    return new Blob(['first'])
  }), /Storage unavailable/)
})
