// Download each private image only as the ZIP stream asks for it. This keeps
// large galleries from holding every original blob in memory at once.
export async function createNoteImagesArchive(paths, getImage) {
  if (!paths?.length) throw new Error('Δεν υπάρχουν εικόνες για λήψη.')

  const { downloadZip } = await import('client-zip')
  async function* images() {
    for (const [index, path] of paths.entries()) {
      const blob = await getImage(path)
      const extension = path.match(/\.(jpg|png|webp|gif)$/i)?.[1]?.toLowerCase()
      if (!extension || !(blob instanceof Blob)) {
        throw new Error('Δεν μπόρεσα να ετοιμάσω όλες τις εικόνες.')
      }
      yield { name: `image-${String(index + 1).padStart(2, '0')}.${extension}`, input: blob }
    }
  }

  return downloadZip(images()).blob()
}
