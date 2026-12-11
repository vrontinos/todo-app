import { createClient } from 'npm:@supabase/supabase-js@2.102.1'

const bucket = 'task-note-images'
const url = Deno.env.get('SUPABASE_URL')!
const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

Deno.serve(async (request) => {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]
  if (!bearer) return new Response('Unauthorized', { status: 401 })

  // The gateway verifies the JWT signature. Cron uses the project's legacy anon JWT;
  // interactive calls must have an authenticated user session.
  let cronToken = false
  try {
    const encoded = bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const claims = JSON.parse(atob(encoded))
    cronToken = claims.role === 'anon' && claims.iss === 'supabase'
  } catch { /* Not a JWT. */ }
  if (!cronToken) {
    const client = createClient(url, anonKey, { auth: { persistSession: false } })
    const { data, error } = await client.auth.getUser(bearer)
    if (error || !data.user) return new Response('Unauthorized', { status: 401 })
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } })
  const { data: buckets, error: bucketListError } = await admin.storage.listBuckets()
  if (bucketListError) {
    console.error('Cannot inspect image bucket:', bucketListError)
    return new Response('Storage unavailable', { status: 500 })
  }
  if (!buckets.some((item) => item.id === bucket)) {
    const { error: createError } = await admin.storage.createBucket(bucket, {
      public: false,
      fileSizeLimit: 5 * 1024 * 1024,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    })
    if (createError) {
      console.error('Cannot create image bucket:', createError)
      return new Response('Storage unavailable', { status: 500 })
    }
  }

  const { data: candidates, error: queryError } = await admin.rpc('pending_note_image_cleanup', {
    p_limit: 100,
  })
  if (queryError) {
    console.error('Image cleanup query failed:', queryError)
    return new Response('Cleanup unavailable', { status: 500 })
  }

  if (!candidates?.length) return Response.json({ cleaned: 0, failed: 0 })

  const { error: batchError } = await admin.storage.from(bucket)
    .remove(candidates.map((row: { path: string }) => row.path))
  if (!batchError) {
    const ids = candidates.map((row: { queue_id: number | null }) => row.queue_id)
      .filter((id: number | null): id is number => id !== null)
    if (ids.length) {
      const { error } = await admin.from('note_image_cleanup_queue').delete().in('id', ids)
      if (error) {
        console.error('Image cleanup queue update failed:', error)
        return new Response('Cleanup incomplete', { status: 500 })
      }
    }
    return Response.json({ cleaned: candidates.length, failed: 0 })
  }

  // A single malformed object must not block all other pending files.
  let cleaned = 0
  let failed = 0
  for (let offset = 0; offset < (candidates?.length || 0); offset += 10) {
    const rows = candidates.slice(offset, offset + 10)
    await Promise.all(rows.map(async (row: { path: string; queue_id: number | null }) => {
      try {
        const { error } = await admin.storage.from(bucket).remove([row.path])
        if (error) throw error
        if (row.queue_id !== null) {
          const { error: queueError } = await admin.from('note_image_cleanup_queue')
            .delete().eq('id', row.queue_id)
          if (queueError) throw queueError
        }
        cleaned += 1
      } catch (error) {
        failed += 1
        console.error('Image cleanup failed:', error)
      }
    }))
  }

  return Response.json({ cleaned, failed }, { status: failed ? 500 : 200 })
})
