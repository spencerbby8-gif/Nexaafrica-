// Pure per-item source adapters, ported 1:1 from the Next.js app's
// lib/ingest/sources/*.ts. Each app adapter is a fetch loop + an inline
// mapping loop; here the mapping loop body is extracted into a pure function
// that takes ONE already-parsed raw item and returns a NormalizedJob or null.
//
// The Worker shadow pipeline fetches the exact same URLs, scans the payload in
// bounded byte slices (see feed-scan.ts) and feeds each raw item through these
// functions. The app's adapters are compared against these functions field by
// field in test/unit/ingest-parity.test.ts.
//
// The only intentional implementation difference: HTML is stripped through
// `htmlToMarkdownAuto` (html-fast.ts), which is byte-identical to the app's
// `htmlToMarkdown` (asserted on every fixture item in the parity test) but
// avoids the quadratic DOM-mutation phase that would blow the 10 ms Workers
// Free-plan CPU budget per step.

import {
  categorizeTitle,
  classifyEligibility,
  detectEmploymentType,
  detectRemote,
  extractSalary,
  isOpenToAfrica,
  parsePostedDate, parseExpiry, providerContract,
  resolveCountry,
  validateJobData,
  type NormalizedJob,
} from './normalize'
import { htmlToMarkdownAuto } from './html-fast'
import { stableSourceId } from './source-id'

// ───────────────────────────── Remotive ─────────────────────────────
// Port of lib/ingest/sources/remotive.ts (mapping loop body verbatim).
// NOTE: `j.description` is passed to htmlToMarkdown exactly like the app —
//       missing/empty → '' → skipped by the <60 length gate below.

export interface RemotiveJob {
  id: number
  url: string
  title: string
  company_name: string
  company_logo: string
  category: string
  tags: string[]
  job_type: string
  publication_date: string
  candidate_required_location: string
  salary: string
  description: string
}

export function mapRemotiveJob(j: RemotiveJob): NormalizedJob | null {
  if (!j.title || !j.company_name) return null

  const description_md = htmlToMarkdownAuto(j.description)
  if (description_md.length < 60) return null

  const location = j.candidate_required_location || 'Worldwide'

  const eligibility = classifyEligibility(location, j.title, description_md)

  return {
    title: j.title.trim(),
    company: j.company_name.trim(),
    company_logo: j.company_logo || null,
    description_md,
    apply_url: j.url,
    category: categorizeTitle(j.title, j.category + ' ' + (j.tags?.join(' ') || '')),
    location,
    country: resolveCountry(location),
    salary_range: j.salary || extractSalary(description_md),
    employment_type: detectEmploymentType(j.job_type, j.title, description_md),
    tags: (j.tags || []).slice(0, 10),
    is_remote: true,
    is_open_to_africa: isOpenToAfrica(eligibility),
    eligibility,
    posted_at: parsePostedDate(j.publication_date),
    source: 'remotive',
    source_id: `remotive:${j.id}`,
    expires_at: null,
  }
}

// ───────────────────────────── RemoteOK ─────────────────────────────

export interface RemoteOKJob {
  id: string
  slug: string
  epoch: number
  date: string
  company: string
  company_logo: string
  position: string
  tags: string[]
  location: string
  description: string
  salary_min: number
  salary_max: number
  apply_url: string
  url: string
}

export function mapRemoteOkJob(j: RemoteOKJob): NormalizedJob | null {
  if (!j.position || !j.company) return null

  // Validate company and title to reject placeholder/bad data
  if (!validateJobData(j.company, j.position)) {
    console.log(`[remoteok] Skipping job with invalid data: company="${j.company}", title="${j.position}"`)
    return null
  }

  // RemoteOK is 100% remote
  const description_md = htmlToMarkdownAuto(j.description)
  if (description_md.length < 60) return null

  const applyUrl = j.apply_url || j.url
  if (!applyUrl) return null

  const eligibility = classifyEligibility(j.location || 'Location not stated', j.position, description_md)
  const salaryRange =
    j.salary_min && j.salary_max
      ? `$${j.salary_min / 1000}k - $${j.salary_max / 1000}k`
      : extractSalary(description_md)

  // Africa friendliness: RemoteOK is global, many worldwide
  const location = j.location || 'Location not stated'

  return {
    title: j.position.trim(),
    company: j.company.trim(),
    company_logo: j.company_logo || null,
    description_md,
    apply_url: applyUrl,
    category: categorizeTitle(j.position, j.tags?.join(' ')),
    location,
    country: resolveCountry(location),
    salary_range: salaryRange,
    employment_type: detectEmploymentType(j.tags?.join(' ') || '', j.position, description_md),
    tags: (j.tags || []).slice(0, 10),
    is_remote: true,
    is_open_to_africa: isOpenToAfrica(eligibility),
    eligibility,
    posted_at: parsePostedDate(j.date) || new Date(j.epoch * 1000).toISOString(),
    source: 'remoteok',
    source_id: `remoteok:${j.id}`,
    expires_at: null,
  }
}

// ───────────────────────────── Himalayas ─────────────────────────────

export interface HimalayasJob {
  guid: string
  title: string
  companyName: string
  companyLogo: string
  excerpt: string
  description: string
  applicationLink: string
  categories: string[]
  parentCategories: string[]
  locationRestrictions: string[]
  minSalary: number | null
  maxSalary: number | null
  currency: string | null
  employmentType: string
  seniority: string
  pubDate: string | number
  salaryPeriod?: string
  expiryDate: string | number | null
}

export function mapHimalayasJob(j: HimalayasJob): NormalizedJob | null {
  if (!j.title || !j.companyName) return null

  // Validate company and title to reject placeholder/bad data
  if (!validateJobData(j.companyName, j.title)) {
    console.log(`[himalayas] Skipping job with invalid data: company="${j.companyName}", title="${j.title}"`)
    return null
  }

  const description_md = htmlToMarkdownAuto(j.description || j.excerpt)
  if (description_md.length < 60) return null

  const location = j.locationRestrictions?.length ? j.locationRestrictions.join(', ') : 'Location not stated'
  const eligibility = classifyEligibility(location, j.title, description_md)

  const salaryRange = j.minSalary && j.maxSalary && j.currency
    ? `${j.currency} ${j.minSalary} – ${j.maxSalary}${j.salaryPeriod ? ` (${j.salaryPeriod})` : ''}`
    : extractSalary(description_md)

  return {
    title: j.title.trim(),
    company: j.companyName.trim(),
    company_logo: j.companyLogo || null,
    description_md,
    apply_url: j.applicationLink,
    category: categorizeTitle(j.title, [...(j.categories || []), ...(j.parentCategories || [])].join(' ')),
    location,
    country: resolveCountry(location),
    salary_range: salaryRange,
    employment_type: providerContract(j.employmentType),
    tags: [...(j.categories || []), ...(j.parentCategories || [])].slice(0, 10),
    is_remote: true,
    is_open_to_africa: isOpenToAfrica(eligibility),
    eligibility,
    posted_at: parsePostedDate(j.pubDate),
    source: 'himalayas',
    source_id: `himalayas:${j.guid}`,
    expires_at: j.expiryDate ? parseExpiry(j.expiryDate) : null,
  }
}

// ───────────────────────────── We Work Remotely ─────────────────────────────

/**
 * Port of the per-item body of lib/ingest/sources/weworkremotely.ts.
 * `itemXml` is the inner text between `<item>` and `</item>` (exactly what the
 * app's `itemRegex` captures as match[1]). `category` is the category slug the
 * app passes in (e.g. "programming").
 */
export function parseWwrItem(itemXml: string, category: string): NormalizedJob | null {
  const titleMatch =
    /<title><!\[CDATA\[(.*?)\]\]><\/title>/i.exec(itemXml) || /<title>(.*?)<\/title>/i.exec(itemXml)
  const linkMatch = /<link>(.*?)<\/link>/i.exec(itemXml)
  const descMatch =
    /<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i.exec(itemXml) ||
    /<description>([\s\S]*?)<\/description>/i.exec(itemXml)
  const pubDateMatch = /<pubDate>(.*?)<\/pubDate>/i.exec(itemXml)

  if (!titleMatch || !linkMatch) return null

  let title = titleMatch[1].trim()
  // WWR titles often include "Company: Title" format - split
  let company = 'Unknown'
  if (title.includes(':')) {
    const parts = title.split(':')
    if (parts.length >= 2) {
      company = parts[0].trim()
      title = parts.slice(1).join(':').trim()
    }
  }

  const link = linkMatch[1].trim()
  const descriptionRaw = descMatch ? descMatch[1] : ''
  const description_md = htmlToMarkdownAuto(descriptionRaw)
  if (description_md.length < 60) return null

  const pubDate = pubDateMatch ? pubDateMatch[1] : null
  const region = /<region>([^<]+)<\/region>/i.exec(itemXml)?.[1].trim()
    const location = region === 'Anywhere in the World' ? 'Worldwide' : region || 'Location not stated'
    const contract = /<type>([^<]+)<\/type>/i.exec(itemXml)?.[1]
    const expiry = /<expires_at>([^<]+)<\/expires_at>/i.exec(itemXml)?.[1]
    const eligibility = classifyEligibility(location, title, description_md)

  // Extract category from URL or use passed category
  const cat = category.replace('remote-', '').replace('-jobs', '') || 'other'

  return {
    title,
    company,
    company_logo: null,
    description_md,
    apply_url: link,
    category: categorizeTitle(title, cat),
    location,
    country: location,
    salary_range: extractSalary(description_md),
    employment_type: providerContract(contract),
    tags: [cat],
    is_remote: true,
    is_open_to_africa: isOpenToAfrica(eligibility),
    eligibility,
    posted_at: parsePostedDate(pubDate),
    source: 'weworkremotely',
    source_id: stableSourceId('weworkremotely', link),
    expires_at: parseExpiry(expiry),
  }
}

// ───────────────────────────── Greenhouses ─────────────────────────────

export interface GreenhouseJob {
  id: number
  title: string
  absolute_url: string
  content: string // HTML
  updated_at: string
  first_published?: string | null
  location: { name: string } | null
  departments?: Array<{ name: string }>
  metadata?: Array<{ name: string; value: string | null }> | null
}

export function mapGreenhouseJob(
  j: GreenhouseJob,
  boardSlug: string,
  companyName: string,
  companyLogo: string | null = null,
): NormalizedJob | null {
  const locationName = j.location?.name ?? null
  const departmentHint = j.departments?.[0]?.name ?? null
  const description_md = htmlToMarkdownAuto(j.content)

  if (!j.absolute_url || !j.title) return null
  if (!detectRemote(locationName, j.title, description_md)) return null

  const eligibility = classifyEligibility(locationName, j.title, description_md)

  return {
    title: j.title.trim(),
    company: companyName,
    company_logo: companyLogo,
    description_md,
    apply_url: j.absolute_url,
    category: categorizeTitle(j.title, departmentHint),
    location: locationName,
    country: resolveCountry(locationName),
    salary_range: extractSalary(description_md),
    employment_type: detectEmploymentType(j.title, description_md),
    tags: departmentHint ? [departmentHint] : [],
    is_remote: true,
    is_open_to_africa: isOpenToAfrica(eligibility),
    eligibility,
    posted_at: j.first_published ? parsePostedDate(j.first_published) : null,
    source: 'greenhouse',
    source_id: `greenhouse:${boardSlug}:${j.id}`,
    expires_at: null,
  }
}
