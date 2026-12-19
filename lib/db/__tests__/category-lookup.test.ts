import { expect, it, vi } from 'vitest'
import { getCategory } from '@/lib/queries'

const query = vi.hoisted(() => ({
  from: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('react', () => ({ cache: (fn: unknown) => fn }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => query }))
vi.mock('@/lib/supabase/service', () => ({}))
vi.mock('@/lib/ai/queries', () => ({}))
vi.mock('@/lib/ai/verified', () => ({}))
vi.mock('@/lib/jobs/columns', () => ({}))
vi.mock('@/lib/jobs/public-feed', () => ({}))
vi.mock('@/lib/jobs/public-policy', () => ({}))
vi.mock('@/lib/jobs/freshness', () => ({}))

it('category detail uses the same schema as the list, without a jobs-only activity filter', async () => {
  const row = { slug: 'engineering', title: 'Engineering', description: null }
  query.maybeSingle.mockResolvedValueOnce({ data: row, error: null })
  expect(await getCategory(row.slug)).toEqual(row)
  expect(query.from).toHaveBeenCalledWith('categories')
  expect(query.select).toHaveBeenCalledWith('slug, title, description')
  expect(query.eq.mock.calls).toEqual([['slug', row.slug]])
})
