import 'server-only'
import { applicationLink } from './listing-labels'
import type { Job, EmploymentType } from '@/lib/types'
import evidence from './source-corrections.json'

// A finite correction ledger for legacy rows, not a live provider feed. Never
// carry a correction forward after a new observation or identity change.
const byObservation = new Map(evidence.map(r => [`${r.sourceId}:${Date.parse(r.observed)}`, r]))
export function sourceRecord(row: Job): Job {
  const job = reconcile({ ...row, apply_url: applicationLink(row.source, row.apply_url) })
  if (job.employment_type === 'full_time' && /\btype:\s*contract\b/i.test((job.description_md || '').replace(/\*/g,''))) {
    return {...job, employment_type:'unknown', contract_conflict:true}
  }
  return job
}

function reconcile(row: Job): Job {
  const match = byObservation.get(`${row.source_id}:${Date.parse(row.last_seen_at || '')}`)
  if (!match || match.company !== row.company || match.title !== row.title) return row
  const pay = match.pay
  const location = match.region === 'Anywhere in the World' ? 'Worldwide' : match.region
  return {
    ...row, location, country: row.source === 'weworkremotely' ? location : row.country,
    posted_at: match.posted, expires_at: match.expires,
    employment_type: match.employment as EmploymentType,
    ...(pay ? {salary_range: `${pay.currency} ${pay.min} – ${pay.max} (${pay.period})`,
      salary_min: pay.min, salary_max: pay.max, salary_currency: pay.currency,
      salary_period: pay.period} : {}),
  }
}
