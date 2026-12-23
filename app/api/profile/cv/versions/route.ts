import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { sections } from '@/lib/profile/tailor'
import { rateLimit } from '@/lib/rate-limit'
const cv = z.record(z.enum(sections), z.string().max(60000))
const schema = z.object({
  original: cv,
  edited: cv,
  role: z.string().max(300),
  description: z.string().max(30000),
})
const reply = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
async function versions(req: Request) {
  const client = await createClient()
  const {
    data: { user },
  } = await client.auth.getUser()
  if (!user) return reply({ error: 'Sign in to access your versions.' }, 401)
  // Bucket access runs on the service role, not the visitor's token: the
  // platform's restore-storage-rls migration (2026-12-19) made the private
  // bucket invisible to authenticated tokens ("Bucket not found"), which this
  // route reports as 503. Authorisation does not move to the browser: the
  // folder is derived from the user id just verified above, and every object
  // name is matched against the version pattern, so no request can address
  // another account's files.
  const storage = createServiceClient().storage.from('cvs'),
    folder = `${user.id}/versions`
  const name = new URL(req.url).searchParams.get('name')
  if (name && !/^\d{13}-[a-f0-9-]{36}\.json$/.test(name))
    return reply({ error: 'Invalid version.' }, 400)
  // A cached download is not evidence that an object still exists after deletion.
  async function exists(key: string) {
    const { data, error } = await storage.list(folder, { search: key, limit: 2 })
    if (error) throw error
    return data.some(item => item.name === key)
  }
  try {
    if (req.method === 'DELETE') {
      if (!name) return reply({ error: 'Select a version.' }, 400)
      const { error } = await storage.remove([`${folder}/${name}`])
      if (error) throw error
      if (await exists(name)) return reply({ error: 'Deletion not confirmed.' }, 503)
      return reply({ ok: true })
    }
    if (req.method === 'GET' && name) {
      if (!(await exists(name))) return reply({ error: 'Version not available.' }, 404)
      const { data, error } = await storage.download(`${folder}/${name}`)
      if (error || !data || data.size > 500000)
        return reply({ error: 'Version not available.' }, 404)
      return reply(schema.parse(JSON.parse(await data.text())))
    }
    const { data: list, error } = await storage.list(folder, {
      limit: 50,
      sortBy: { column: 'name', order: 'desc' },
    })
    if (error) throw error
    if (req.method === 'GET') return reply(list.map((f) => f.name))
    if (list.length >= 30)
      return reply(
        { error: 'Delete an older version first (30 maximum).' },
        409,
      )
    if (!rateLimit(`versions:${user.id}`, { limit: 30, windowMs: 3600000 }).ok)
      return reply({ error: 'Try again in an hour.' }, 429)
    if (Number(req.headers.get('content-length')) > 500000)
      return reply({ error: 'Document too large.' }, 413)
    const parsed = schema.safeParse(await req.json())
    if (!parsed.success) return reply({ error: 'Check section lengths.' }, 400)
    const content = Buffer.from(JSON.stringify(parsed.data))
    if (content.length > 500000)
      return reply({ error: 'Document too large.' }, 413)
    const key = `${Date.now()}-${crypto.randomUUID()}.json`
    const upload = await storage.upload(`${folder}/${key}`, content, {
      contentType: 'application/json',
      cacheControl: '0',
      upsert: false,
    })
    if (upload.error) throw upload.error
    return reply({ name: key })
  } catch {
    return reply(
      { error: 'Private storage unavailable. Keep this page open and retry.' },
      503,
    )
  }
}
export { versions as GET, versions as POST, versions as DELETE }
