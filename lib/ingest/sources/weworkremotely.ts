import { stableSourceId } from '@/lib/ingest/source-id'
import {
  categorizeTitle,
  classifyEligibility,
  detectEmploymentType,
  extractSalary,
  htmlToMarkdown,
  isOpenToAfrica,
  parsePostedDate, parseExpiry, providerContract,
  resolveCountry,
  type NormalizedJob,
} from '@/lib/ingest/normalize'

interface WWRJob {
  title: string
  company: string
  location: string
  description: string
  link: string
  pubDate: string
  category: string
}

/**
 * Work budget. The WWR feed is a multi-megabyte XML document and every item is
 * parsed with several regexes plus an HTML→markdown pass. On the Workers Free
 * plan one invocation gets ~10 ms of CPU, and the six-feed `...All()` run blew
 * through it and was killed with `error code: 1102` — repeatedly, in production,
 * which is why these rows aged out of the feed instead of being refreshed.
 * Reading at most MAX_FEED_BYTES and stopping at MAX_ITEMS_PER_FEED keeps the
 * parse bounded; a truncated tail can only lose the last, partially-read item,
 * which the regexes already skip.
 */
const MAX_FEED_BYTES = 1_200_000
const MAX_ITEMS_PER_FEED = 60
/** Total items per invocation across all categories. */
const MAX_ITEMS_TOTAL = 150

export async function fetchWeWorkRemotely(category: string = 'remote-jobs'): Promise<NormalizedJob[]> {
  // WWR has RSS feeds per category: https://weworkremotely.com/categories/{category}/feed or /remote-jobs.rss
  const url = category === 'remote-jobs' 
    ? 'https://weworkremotely.com/remote-jobs.rss'
    : `https://weworkremotely.com/categories/remote-${category}-jobs.rss`
  
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Nexa Africa Job Aggregator', 'Accept': 'application/rss+xml, application/xml' },
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`WWR ${category} → ${res.status} ${res.statusText}`)
  
  const xml = (await res.text()).slice(0, MAX_FEED_BYTES)
  const out: NormalizedJob[] = []
  
  // Simple RSS parsing without heavy library - extract items
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi
  let match: RegExpExecArray | null
  
  while ((match = itemRegex.exec(xml)) !== null) {
    if (out.length >= MAX_ITEMS_PER_FEED) break
    const itemXml = match[1]
    
    const titleMatch = /<title><!\[CDATA\[(.*?)\]\]><\/title>/i.exec(itemXml) || /<title>(.*?)<\/title>/i.exec(itemXml)
    const linkMatch = /<link>(.*?)<\/link>/i.exec(itemXml)
    const descMatch = /<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i.exec(itemXml) || /<description>([\s\S]*?)<\/description>/i.exec(itemXml)
    const pubDateMatch = /<pubDate>(.*?)<\/pubDate>/i.exec(itemXml)
    
    if (!titleMatch || !linkMatch) continue
    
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
    const description_md = htmlToMarkdown(descriptionRaw)
    if (description_md.length < 60) continue
    
    const pubDate = pubDateMatch ? pubDateMatch[1] : null
    const region = /<region>([^<]+)<\/region>/i.exec(itemXml)?.[1].trim()
    const location = region === 'Anywhere in the World' ? 'Worldwide' : region || 'Location not stated'
    const contract = /<type>([^<]+)<\/type>/i.exec(itemXml)?.[1]
    const expiry = /<expires_at>([^<]+)<\/expires_at>/i.exec(itemXml)?.[1]
    const eligibility = classifyEligibility(location, title, description_md)
    
    // Extract category from URL or use passed category
    const cat = category.replace('remote-', '').replace('-jobs','') || 'other'
    
    out.push({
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
    })
  }
  
  return out
}

export async function fetchWeWorkRemotelyAll(): Promise<NormalizedJob[]> {
  // Fetch multiple categories for broader coverage
  const categories = ['programming', 'design', 'devops', 'product', 'customer-support', 'sales-and-marketing']
  const allJobs: NormalizedJob[] = []
  
  for (const cat of categories) {
    if (allJobs.length >= MAX_ITEMS_TOTAL) break
    try {
      const jobs = await fetchWeWorkRemotely(cat)
      // Never exceed the per-invocation budget: take only the room that is left.
      allJobs.push(...jobs.slice(0, MAX_ITEMS_TOTAL - allJobs.length))
      await new Promise(r => setTimeout(r, 500)) // Rate limit: be nice
    } catch (e) {
      console.log(`[WWR] ${cat} failed:`, e instanceof Error ? e.message : String(e))
    }
  }
  
  // Deduplicate by apply_url within this batch
  const seen = new Set<string>()
  return allJobs.filter(j => {
    if (seen.has(j.apply_url)) return false
    seen.add(j.apply_url)
    return true
  })
}
