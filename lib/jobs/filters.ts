import type { JobFilters } from '@/lib/types'
export function jobFilterParams(filters: JobFilters): URLSearchParams {
  const p = new URLSearchParams()
  if (filters.category) p.set('category', filters.category)
  if (filters.country) p.set('country', filters.country)
  if (filters.remoteOnly) p.set('remote', '1')
  if (filters.openToAfrica) p.set('africa', '1')
  if (filters.usdOnly) p.set('usd', '1')
  if (filters.verifiedOnly) p.set('verified', '1')
  if (filters.employmentType) p.set('employment_type', filters.employmentType)
  if (filters.freshDays) p.set('fresh', String(filters.freshDays))
  if (filters.q) p.set('q', filters.q)
  if (filters.sort) p.set('sort', filters.sort)
  if (filters.location) p.set('location', filters.location)
  if (filters.level) p.set('level', filters.level)
  if (filters.annual) p.set('annual', String(filters.annual))
  return p
}

export const jobTypes = [
  'full_time',
  'part_time',
  'contract',
  'freelance',
  'consultant',
  'temporary',
  'internship',
] as const
export const levels = [
  'entry',
  'junior',
  'senior',
  'lead',
  'staff',
  'principal',
  'intern',
]
export function parseSearch(p: URLSearchParams): JobFilters {
  const text = (name: string) => p.get(name)?.trim().slice(0, 120) || undefined
  const sort = text('sort'),
    level = text('level'),
    annual = Number(text('annual')),
    fresh = Number(text('fresh'))
  return {
    q: text('q'),
    category: text('category'),
    country: text('country'),
    location: text('location'),
    employmentType: jobTypes.find((t) => t === text('employment_type')),
    verifiedOnly: p.get('verified') === '1',
    usdOnly: p.get('usd') === '1',
    remoteOnly: p.get('remote') === '1',
    openToAfrica: p.get('africa') === '1',
    freshDays: [1, 3, 7, 30].includes(fresh) ? fresh : undefined,
    sort:
      sort === 'oldest' || sort === 'company' || sort === 'title'
        ? sort
        : undefined,
    level: level && levels.includes(level) ? level : undefined,
    annual:
      Number.isSafeInteger(annual) && annual > 0 && annual <= 10000000
        ? annual
        : undefined,
    page: Math.max(1, Math.min(10000, Math.trunc(Number(text('page')) || 1))),
    // The paged view used to be pinned to 10 rows per page and silently ignored
    // `?limit=`, so 137 eligible roles arrived as fourteen screens of ten — the
    // "only a handful of jobs" report. 20 is the default, 100 the ceiling, and an
    // explicit `limit` is honoured instead of being discarded.
    limit: Math.max(1, Math.min(100, Math.trunc(Number(text('limit')) || 20))),
  }
}
