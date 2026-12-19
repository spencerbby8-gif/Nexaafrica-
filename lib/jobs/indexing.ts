import type { Job } from '@/lib/types'
import { publication } from './dates'
import { COUNTRIES } from '@/lib/countries'
import { getCleanMarkdownForRender } from '@/lib/cleanDescription'
import { siteUrl } from '@/lib/site'

export function indexable(job: Job, now = Date.now()) {
  return !/^(rejected|suppressed|removed|closed|blocked)$/i.test(job.moderation_status || '') && job.is_active === true && !job.is_flagged && !job.duplicate_of &&
    !!job.slug && !!job.title?.trim() && !!job.company?.trim() && !/^(unknown|confidential|n\/a)$/i.test(job.company.trim()) &&
    /^https?:\/\/[^/\s]+\//i.test(job.apply_url) && (job.description_md?.trim().length || 0) >= 120 &&
    (!job.expires_at || Date.parse(job.expires_at) > now) &&
    Date.parse(job.last_seen_at || '') <= now && now - Date.parse(job.last_seen_at || '') <= 7 * 86400000
}

export function contentDate(job: Job, now = Date.now()) {
  const t = Date.parse(job.materially_changed_at || '')
  return Number.isFinite(t) && t <= now ? new Date(t) : undefined
}

const types: Record<string,string> = { full_time:'FULL_TIME',part_time:'PART_TIME',contract:'CONTRACTOR',internship:'INTERN',temporary:'TEMPORARY' }
const periods: Record<string,string> = {hourly:'HOUR', monthly:'MONTH', annual:'YEAR', yearly:'YEAR',weekly:'WEEK',daily:'DAY'}
const escape = (s: string) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')

// Called only after the shared public predicate. A board's generic remote
// tag or an inferred country is not an applicant-location requirement.
export function jobPosting(job: Job, now = Date.now()) {
  const posted = publication(job,now)
  if (!indexable(job,now) || !posted || !job.is_remote || job.source !== 'himalayas' || !job.source_id?.startsWith('himalayas:') || !job.location || job.eligibility !== 'explicit') return null
  const countries = job.location.split(',').map(s => s.trim())
  if (!countries.every(name => COUNTRIES.some(c => c.iso && c.name === name))) return null
  const text = getCleanMarkdownForRender(job.description_md)
  if (text.length < 120 || /\b(?:hybrid (?:role|work)|on[- ]site (?:job|role)|must (?:work|be) (?:in|at) (?:our|the) office)\b/i.test(text)) return null
  const description = `<p>Remote · ${escape(job.location)}</p>` + text.split(/\n{2,}/).map(p=>`<p>${escape(p).replace(/\n/g,'<br>')}</p>`).join('')
  const {salary_min:min, salary_max:max, salary_currency:currency, salary_period:period} = job
  const salary = min && max && min > 0 && max >= min && currency && /^[A-Z]{3}$/.test(currency) && period && periods[period] &&
    job.salary_range === `${currency} ${min} – ${max} (${period})` ? {
      '@type':'MonetaryAmount', currency,
      value:{'@type':'QuantitativeValue',minValue:min,maxValue:max,unitText:periods[period]},
    } : undefined
  return {
    '@context':'https://schema.org', '@type':'JobPosting', title:job.title, description,
    datePosted:new Date(posted).toISOString(), url:siteUrl(`/role/${job.slug}`),
    ...(job.expires_at ? {validThrough:new Date(job.expires_at).toISOString()} : {}),
    ...(types[job.employment_type] ? {employmentType:types[job.employment_type]} : {}),
    ...(salary ? {baseSalary:salary} : {}),
    hiringOrganization:{'@type':'Organization',name:job.company},
    jobLocationType:'TELECOMMUTE',directApply:false,
    applicantLocationRequirements:countries.map(name=>({'@type':'Country',name})),
  }
}
