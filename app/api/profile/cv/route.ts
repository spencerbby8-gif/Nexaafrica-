import { createClient } from '@/lib/supabase/server'
import { rateLimit } from '@/lib/rate-limit'
import { extractPdfText } from '@/lib/profile/pdf'
import { splitCV } from '@/lib/profile/tailor'
export const runtime = 'nodejs'
export const maxDuration = 60
const max = 4 * 1024 * 1024
function reply(body: object, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}
export async function POST(request: Request) {
  const client = await createClient()
  const {
    data: { user },
  } = await client.auth.getUser()
  if (!user) return reply({ error: 'Sign in again to continue.' }, 401)
  if (!rateLimit(`cv:${user.id}`, { limit: 5, windowMs: 3600000 }).ok)
    return reply(
      {
        error:
          'Upload limit reached. Try again in an hour or enter text manually.',
      },
      429,
    )
  if (Number(request.headers.get('content-length')) > max + 65536)
    return reply({ error: 'Choose a PDF under 4 MB.' }, 413)
  try {
    const file = (await request.formData()).get('file')
    if (
      !(file instanceof File) ||
      !file.size ||
      file.type !== 'application/pdf' ||
      !file.name.toLowerCase().endsWith('.pdf')
    )
      return reply({ error: 'Choose a non-empty PDF.' }, 400)
    if (file.size > max)
      return reply({ error: 'Choose a PDF under 4 MB.' }, 413)
    const bytes = Buffer.from(await file.arrayBuffer())
    if (bytes.subarray(0, 5).toString() !== '%PDF-')
      return reply(
        { error: 'This is not a PDF. Export it again from your editor.' },
        422,
      )
    const text = await extractPdfText(bytes)
    if (text.length < 80 || text.length > 60000)
      return reply(
        {
          error:
            'Use a text PDF with 80–60,000 readable characters, or paste the text manually.',
        },
        422,
      )
    return reply({ text, sections: splitCV(text) })
  } catch {
    return reply(
      {
        error:
          'Could not read this PDF. Use an unlocked text PDF of up to 12 pages, or enter text manually.',
      },
      422,
    )
  }
}
