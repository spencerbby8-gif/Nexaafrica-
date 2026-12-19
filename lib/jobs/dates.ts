import type { Job } from '@/lib/types'

// The hosted insert trigger substitutes created_at when a source date is
// absent. It is still a stable cursor, never evidence of publication.
export function publication(job: Pick<Job, 'posted_at' | 'created_at'>, now = Date.now()) {
  const time = Date.parse(job.posted_at)
  return Number.isFinite(time) && time <= now && time !== Date.parse(job.created_at) ? job.posted_at : null
}

export function observationLabel(seen: string | null | undefined, now = Date.now()) {
  const time = Date.parse(seen || '')
  if (!Number.isFinite(time) || time > now) return 'Observation unknown'
  return `Last seen ${new Date(time).toISOString().slice(0, 10)} UTC · ${now-time > 48*3600000 ? 'Recheck overdue' : 'Source observation, not verification'}`
}

// The catalogue already requires a recent observation. Publication can be much older.
export function olderPublication(published: string | null, now: number) {
  return published !== null && Date.parse(published) < now - 90 * 86400000
}
