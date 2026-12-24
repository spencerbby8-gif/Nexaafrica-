import { publicPage } from '@/lib/ai/public-page'
import { roleRestriction, africanHiringEvidence, globalHiringEvidence } from '@/lib/eligibility-evidence'
import { evaluateLocationPolicy, AFRICA_LOCATION_RE } from '@/lib/locationPolicy'
import type { Job } from "@/lib/types"
import { cleanDescription } from "@/lib/cleanDescription"
import { extractIntelligence as deterministicExtract } from "@/lib/intelligence"
import { aiGateway, type ProviderCallDiag } from "../gateway"

interface AIResp {
  africa_eligibility: "explicit"|"likely"|"restricted"|"unknown"; africa_confidence: number; africa_evidence: string|null
  country_restrictions: string[]; visa_sponsorship: "available"|"not_available"|"unknown"|"conditional"; visa_confidence: number
  remote_eligibility: "fully_remote"|"hybrid"|"onsite"|"unknown"; remote_confidence: number; remote_evidence: string|null; timezone_requirements: string|null
  salary_min: number|null; salary_max: number|null; salary_currency: string|null; salary_period: string|null; salary_is_estimated: boolean
  salary_transparency: "disclosed"|"estimated"|"undisclosed"|"unknown"; salary_confidence: number; salary_evidence: string|null
  company_legitimacy: "verified"|"likely_legit"|"unknown"|"suspicious"; company_confidence: number; company_evidence: string|null
  // [PHASE-4C] per-dimension model reasoning (job-specific, grounded). null when the dimension is unknown/abstained.
  africa_reasoning?: string|null; remote_reasoning?: string|null; salary_reasoning?: string|null; company_reasoning?: string|null; experience_reasoning?: string|null; quality_reasoning?: string|null
  job_quality: "high"|"medium"|"low"|"unknown"; job_quality_confidence: number; job_quality_evidence: string|null
  experience_level: "entry"|"mid"|"senior"|"executive"|"unknown"; experience_confidence: number
  required_skills: string[]; transferable_skills: string[]; missing_skills: string[]
  hiring_urgency: "high"|"medium"|"low"|"unknown"; hiring_urgency_confidence: number
}

const AF: AIResp = { africa_eligibility:"unknown",africa_confidence:0,africa_evidence:null,country_restrictions:[],visa_sponsorship:"unknown",visa_confidence:0,remote_eligibility:"unknown",remote_confidence:0,remote_evidence:null,timezone_requirements:null,salary_min:null,salary_max:null,salary_currency:null,salary_period:null,salary_is_estimated:false,salary_transparency:"unknown",salary_confidence:0,salary_evidence:null,company_legitimacy:"unknown",company_confidence:0,company_evidence:null,africa_reasoning:null,remote_reasoning:null,salary_reasoning:null,company_reasoning:null,experience_reasoning:null,quality_reasoning:null,job_quality:"unknown",job_quality_confidence:0,job_quality_evidence:null,experience_level:"unknown",experience_confidence:0,required_skills:[],transferable_skills:[],missing_skills:[],hiring_urgency:"unknown",hiring_urgency_confidence:0 }

/**
 * Parse the model's response as the structured intelligence schema.
 * Returns the merged AIResp on success, null when the text contains no
 * parseable JSON object (the model returned prose / partial / broken JSON).
 */
function parseAiJson(text: string): AIResp | null {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const v = JSON.parse(m[0])
    if (typeof v !== "object" || v === null) return null
    return { ...AF, ...v }
  } catch {
    return null
  }
}

/**
 * P6: lightweight liveness probe — a real HTTP request to the apply_url
 * to detect dead/blocked listings. Used for ATS-hosted jobs whose stored
 * description_md gives a synthetic 200 (so dead ATS listings would
 * otherwise never be flagged). Returns the true HTTP status, or null on
 * timeout/abort (treated as "could not verify", not "dead").
 */
async function probeLiveness(url: string, timeoutMs = 6000): Promise<number | null> {
  try {
    const c = new AbortController()
    const t = setTimeout(() => c.abort(), timeoutMs)
    const res = await publicPage(url, {
      method: "GET",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; NexaBot/2.0; +https://v0-nexaafrica.vercel.app)" },
      signal: c.signal,
      redirect: "error",
    })
    clearTimeout(t)
    return res.status
  } catch {
    return null // timeout / network error — unverifiable, not dead
  }
}

/**
 * Fetch the job page from its apply URL.
 * For ATS pages (Greenhouse, Ashby, etc.), returns stored description_md.
 */
/**
 * Fetch the job page from its apply URL.
 * For ATS pages (Greenhouse, Ashby, etc.), returns stored description_md.
 */
async function fetchJobPage(url: string, job: Job): Promise<{ text: string; status: number | null }> {
  const atsHosts = ['boards.greenhouse.io','jobs.ashbyhq.com','jobs.lever.co','apply.workable.com','jobs.smartrecruiters.com','recruitee.com','comeet.com','personio.com']
  const urlHost = (() => { try { return new URL(url).hostname } catch { return '' } })()
  const isAtsPage = atsHosts.some(h => urlHost.includes(h))
  
  if (isAtsPage) {
    const desc = job.description_md || ''
    // P6: real liveness probe against the live apply_url (not the stored
    // description) so dead ATS listings (404/410) get flagged for sweep.
    const liveStatus = await probeLiveness(url)
    return { text: desc.length >= 100 ? desc : '', status: liveStatus }
  }

  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const c = new AbortController()
      const t = setTimeout(() => c.abort(), 8000 + attempt * 4000)
      const res = await publicPage(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; NexaBot/2.0; +https://nexaafrica.vercel.app)",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.5",
        },
        signal: c.signal,
        redirect: "error",
      })
      clearTimeout(t)
      if (res.ok) {
        const html = await res.text()
        const { cleanDescription } = await import("@/lib/cleanDescription")
        const text = cleanDescription(html)
        if (text.length >= 100) return { text, status: res.status }
        if (attempt < 2) { await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); continue }
        return { text, status: res.status }
      }
      if (attempt < 2) { await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); continue }
    } catch { if (attempt < 2) { await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); continue } }
  }
  return { text: "", status: null }
}

/**
 * [FIX #4] Fetch company website for legitimacy verification.
 * Extracts domain from apply_url and fetches the company homepage.
 */
async function fetchCompanyPage(job: Job): Promise<string> {
  try {
    // Try to get company website from the job description or apply URL domain
    const applyUrl = new URL(job.apply_url)
    const domain = applyUrl.hostname
    
    // Skip ATS domains - they're not the company website
    const atsDomains = ['greenhouse.io','ashbyhq.com','lever.co','workable.com','smartrecruiters.com','recruitee.com','comeet.com','personio.com','linkedin.com','indeed.com','glassdoor.com']
    if (atsDomains.some(d => domain.includes(d))) {
      // P6: for ATS-hosted listings, attempt the company's own careers page
      // as a richer source of Africa/visa/remote evidence.
      const company = (job as any).company || ''
      if (company.length >= 3) {
        const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, '')
        for (const tld of ['.com', '.io', '.co']) {
          try {
            const c2 = new AbortController()
            const t2 = setTimeout(() => c2.abort(), 5000)
            const r2 = await publicPage(`https://${slug}${tld}/careers`, {
              headers: { "User-Agent": "Mozilla/5.0 (compatible; NexaBot/2.0; +https://v0-nexaafrica.vercel.app)" },
              signal: c2.signal, redirect: "error",
            })
            clearTimeout(t2)
            if (r2.ok) {
              const html2 = await r2.text()
              const { cleanDescription } = await import("@/lib/cleanDescription")
              const text2 = cleanDescription(html2)
              if (text2.length >= 200) return text2.slice(0, 2000)
            }
          } catch {}
        }
      }
      // [PHASE-4B] Last fallback: the employer's own ATS board page
      // (apply_url origin + board slug). A live, branded employer board is
      // genuine fetched evidence when slug-domain heuristics fail (corporate
      // domains that differ from the company name, e.g. Reddit/redditinc).
      try {
        const segs = applyUrl.pathname.split("/").filter(Boolean)
        const boardRoot = segs.length > 0 ? `${applyUrl.origin}/${segs[0]}` : applyUrl.origin
        const c3 = new AbortController()
        const t3 = setTimeout(() => c3.abort(), 5000)
        const r3 = await publicPage(boardRoot, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; NexaBot/2.0; +https://v0-nexaafrica.vercel.app)" },
          signal: c3.signal, redirect: "error",
        })
        clearTimeout(t3)
        if (r3.ok) {
          const html3 = await r3.text()
          const { cleanDescription: cd3 } = await import("@/lib/cleanDescription")
          const text3 = cd3(html3)
          if (text3.length >= 200) return text3.slice(0, 2000)
        }
      } catch {}
      return ""
    }
    
    // Fetch company homepage
    const companyUrl = `https://${domain}`
    const c = new AbortController()
    const t = setTimeout(() => c.abort(), 6000)
    const res = await publicPage(companyUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NexaBot/2.0; +https://nexaafrica.vercel.app)",
        "Accept": "text/html",
      },
      signal: c.signal,
      redirect: "error",
    })
    clearTimeout(t)
    if (res.ok) {
      const html = await res.text()
      const { cleanDescription } = await import("@/lib/cleanDescription")
      const text = cleanDescription(html)
      // Only return if we got meaningful content
      if (text.length >= 200) return text.slice(0, 2000)
    }
  } catch {}
  return ""
}

// [PHASE-4E] Word-boundary context extraction. The old version sliced a fixed
// +-120 chars around the match, so evidence began/ended MID-WORD ("ss Europe…",
// "…work of yo"). That read as chopped, untrustworthy fragments. Snap both ends
// outward/inward to the nearest whitespace so every quote starts and ends on a
// whole word. Evidence content only — verdicts/confidence are untouched.
function extractCtx(text: string, re: RegExp): string|null {
  const m = text.match(re); if (!m) return null
  const i = m.index || 0
  let start = Math.max(0, i - 120)
  let end = Math.min(text.length, i + (m[0]?.length || 0) + 120)
  if (start > 0) {
    const seg = text.slice(start, Math.min(text.length, start + 60))
    let ws = -1; for (let k = 0; k < seg.length; k++) { if (/\s/.test(seg[k])) { ws = k; break } }
    if (ws >= 0) start += ws + 1
  }
  if (end < text.length) {
    const segStart = Math.max(0, end - 60)
    const seg = text.slice(segStart, end)
    let ws = -1; for (let k = seg.length - 1; k >= 0; k--) { if (/\s/.test(seg[k])) { ws = k; break } }
    if (ws > 0) end = segStart + ws
  }
  return text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 240) || null
}

// [V2] Full African country/demonym list — explicit Africa mention detection.
const AFRICA_RE = /(\bafrica\b|\bafrican\b|nigeria|kenya|ghana|south africa|egypt|morocco|rwanda|uganda|ethiopia|tanzania|tunisia|senegal|algeria|zimbabwe|namibia|cameroon|ivory coast|c[ôo]te d'ivoire|mali|niger|burkina faso|benin|togo|sierra leone|liberia|guinea|gambia|mauritania|chad|sudan|south sudan|somalia|djibouti|eritrea|libya|botswana|lesotho|eswatini|swaziland|malawi|mozambique|angola|zambia|congo|gabon|equatorial guinea|central african republic|comoros|madagascar|mauritius|seychelles|cabo verde|lagos|nairobi|accra|addis ababa|cairo|casablanca|kigali|kampala|dar es salaam|johannesburg|abuja)/i

// [V2] Location/work-authorization restriction language — expanded beyond the
// old "us only" set to reduce false "unknown" for genuinely locked roles.
const RESTRICT_RE = /\b(us only|uk only|eu only|must (?:reside|be based|be located|be residing|be resident)|residents? only|citizens? only|must be authorized|work authori[sz]ation (?:in|for|required)|authorized to work in (?:the )?(?:us|usa|united states|uk|canada|eu)|(?:us|uk|eu|canada|australia) (?:work )?(?:authorization|eligibility|citizenship|resident)(?: required| is required)?|no (?:visa )?(?:sponsorship|sponsoring)|cannot (?:provide )?sponsorship|(?:green card|citizenship) required|(?:based|located|residing) in (?:the )?(?:us|usa|united states|uk|united kingdom|canada|eu|europe|germany|france|spain|italy|netherlands|poland|sweden|norway|denmark|finland|belgium|austria|switzerland|ireland|portugal|australia|new zealand|india|singapore|japan|israel|uae|dubai|qatar|saudi arabia|turkey|brazil|mexico|argentina|colombia|chile|philippines|indonesia|vietnam|thailand|malaysia|south korea|taiwan|hong kong|latam|apac)|candidates? (?:must|need|should|will) (?:be|to be) (?:based|located|residing|in)|(?:location|locations?)[:\-—]\s*(?:us|usa|united states|uk|u\.?k\.?|canada|eu)|within (?:the )?(?:us|united states|uk|canada|eu))/i

const EMEA_RE = /\b(emea|europe, the middle east and africa|europe\s*\/\s*middle east\s*\/\s*africa|middle east and africa)\b/i

// [V2] Restricted-region location lock: country/location fields pointing at a
// locked region with no global-outreach language anywhere → restricted.
const LOCATION_RESTRICTED_RE = /^(us|usa|u\.?s\.?|united\s+states|uk|u\.?k\.?|united\s+kingdom|canada|eu|europe|germany|france|spain|italy|netherlands|poland|sweden|norway|denmark|finland|belgium|austria|switzerland|ireland|portugal|australia|new\s+zealand|india|singapore|japan|israel|uae|dubai|qatar|saudi\s+arabia|turkey|brazil|mexico|argentina|colombia|chile|philippines|indonesia|vietnam|thailand|malaysia|south\s+korea|taiwan|hong\s+kong|latam|apac)$/i
const GLOBAL_OUTREACH_RE = /\b(worldwide|anywhere|emea|\bafrica\b|any\s+(time\s*zone|location|country)|remote\s*[-—,]?\s*(global|worldwide|anywhere|international)|distributed\s+(team|workforce)|work\s+from\s+anywhere|global(?:ly)?\s+remote)\b/i

function regexAfrica(text: string, job: Job): Partial<AIResp> {
  const t = text.toLowerCase()
  // Explicit Africa mention — highest tier.
  const bound = evaluateLocationPolicy(job.location, job.country, text)
  if (bound.bound) return { africa_eligibility: 'restricted', africa_confidence: 0, africa_evidence: roleRestriction(text) }
  const af = africanHiringEvidence(text)
  if (af) return { africa_eligibility: "explicit", africa_confidence: 75, africa_evidence: af }
  // Hard restriction language — restricted before any "likely" inference.
  if (roleRestriction(text)) return {
    africa_eligibility: "restricted", africa_confidence: 70, africa_evidence: extractCtx(text, RESTRICT_RE),
    country_restrictions: extractRestrictions(text),
  }
  // Location lock: the posting is located in a restricted region with no
  // global-outreach language anywhere (reduces false "unknown").
  const locText = `${job.country || ""} ${job.location || ""}`.trim()
  const locParts = locText.split(/[,;]/).map((p: string) => p.trim()).filter(Boolean)
  const anyRestrictedPart = locParts.some((p: string) => LOCATION_RESTRICTED_RE.test(p))
  const anyGlobalPart = locParts.some((p: string) => GLOBAL_OUTREACH_RE.test(p))
  if (locText && anyRestrictedPart && !anyGlobalPart && !GLOBAL_OUTREACH_RE.test(t)) {
    return { africa_eligibility: "restricted", africa_confidence: 60, africa_evidence: extractCtx(text, /(remote|location)/i) }
  }
  // EMEA / global outreach → likely.
  if (globalHiringEvidence(text)) {
    return { africa_eligibility: "likely", africa_confidence: 55, africa_evidence: globalHiringEvidence(text) }
  }
  return {}
}

function regexRemote(text: string, isRemote: boolean): Partial<AIResp> {
  const t=text.toLowerCase()
  if(/fully remote|work from anywhere|remote.*worldwide|100% remote|remote-first|remote first|remote \(anywhere|distributed team|remote.?(global|anywhere|international)/i.test(t)||isRemote) return {remote_eligibility:"fully_remote",remote_confidence:40,remote_evidence:extractCtx(text,/fully remote|work from anywhere|remote/i)}
  if(/hybrid|2 days in office|3 days in office|in[- ]office (?:days|2|3)|partially remote/i.test(t)) return {remote_eligibility:"hybrid",remote_confidence:65,remote_evidence:extractCtx(text,/hybrid|days in office|partially remote/i)}
  if(/onsite|on-site|in[- ]office\b|must work from (?:our )?(?:office|headquarters)|not remote/i.test(t)) return {remote_eligibility:"onsite",remote_confidence:65,remote_evidence:extractCtx(text,/onsite|on-site|in[- ]office|not remote/i)}
  return {}
}

function regexSalary(text: string, job: Job): Partial<AIResp> {
  const i=deterministicExtract({title:job.title,description:text,location:job.location,tags:job.tags})
  if(i.salary) return {salary_min:i.salary.min,salary_max:i.salary.max,salary_currency:i.salary.currency,salary_period:i.salary.period,salary_is_estimated:false,salary_transparency:"disclosed",salary_confidence:90,salary_evidence:i.salary.raw}
  if(job.salary_min!=null||job.salary_max!=null||job.salary_range) return {salary_min:job.salary_min,salary_max:job.salary_max,salary_currency:job.salary_currency,salary_period:job.salary_period,salary_is_estimated:false,salary_transparency:"disclosed",salary_confidence:70,salary_evidence:job.salary_range||null}
  return {}
}

/**
 * [FIX #4] Regex-based company legitimacy check from company page text.
 */
function regexCompany(text: string, job: Job): Partial<AIResp> {
  if (!text || text.length < 100) return {}
  const t = text.toLowerCase()
  // [V2] Positive signals — expanded set.
  const hasAbout = /about us|our mission|our team|founded in|who we are/i.test(t)
  const hasContact = /contact|email|phone|address/i.test(t)
  const hasPrivacy = /privacy policy|terms of service|cookie policy/i.test(t)
  const hasCareers = /careers|jobs|join us|open (positions|roles)|we're hiring|we are hiring/i.test(t)
  const hasLegal = /copyright|©|all rights reserved|legal notice/i.test(t)
  const hasLinkedIn = /linkedin|twitter|instagram|facebook|youtube/i.test(t)
  
  let legitimacy: "verified"|"likely_legit"|"unknown"|"suspicious" = "unknown"
  let confidence = 0
  let evidence = ""
  
  const positiveSignals = [hasAbout, hasContact, hasPrivacy, hasCareers, hasLegal, hasLinkedIn].filter(Boolean).length
  // [V2] Require at least one identity signal (about/legal) — a page that only
  // mentions "jobs" is not evidence of a real employer.
  const hasIdentity = hasAbout || hasLegal
  if (positiveSignals >= 4 && hasIdentity) {
    legitimacy = "likely_legit"
    confidence = 40 + positiveSignals * 8
    evidence = `Company website has ${positiveSignals}/6 legitimacy signals (about, contact, privacy, careers, legal, social)`
  } else if (positiveSignals >= 3 && hasIdentity) {
    legitimacy = "likely_legit"
    confidence = 32
    evidence = `Company website has ${positiveSignals}/6 legitimacy signals`
  } else if (positiveSignals >= 2) {
    legitimacy = "likely_legit"
    confidence = 22
    evidence = `Company website has ${positiveSignals}/6 signals (weak)`
  }
  
  return { company_legitimacy: legitimacy, company_confidence: confidence, company_evidence: evidence || null }
}

// [V2] Timezone requirements — only when the posting actually mentions time
// zones or working-hours overlap. Never inferred.
const TZ_RE = /\b(CET|CEST|GMT|UTC|EST|EDT|CST|CDT|PST|PDT|BST|EET|EEST|IST|JST|AEST|GMT[+-]\d{1,2}|UTC[+-]\d{1,2})\b|work(?:ing)?\s+(?:hours|within)\s+(?:the\s+)?(?:us|uk|eu|european|eastern|central|pacific)\s*(?:time\s*)?(?:zones?|hours)?|overlap\s+(?:with\s+)?(?:us|uk|european|eastern|central|pacific)\s*(?:time\s*)?(?:zones?|hours)?|(?:us|uk|european|eastern|central|pacific)\s+(?:business\s+)?hours|time[- ]?zone[s]?\s+(?:overlap|requirement|required)|must\s+(?:be\s+)?available\s+(?:during|in)\s+(?:the\s+)?(?:us|uk|eu|european)\s+(?:time\s*)?(?:zones?|hours)?/i

function regexTimezone(text: string): Partial<AIResp> {
  const m = TZ_RE.exec(text)
  if (!m) return {}
  const tz = m[0].trim().replace(/\s+/g, " ")
  return {
    timezone_requirements: tz.length <= 80 ? tz : tz.slice(0, 77) + "...",
  }
}

// [V4] Extract hiring-location restrictions (countries/regions) from
// restriction language — feeds country_restrictions so the UI can show WHERE
// a role is open. Only regions explicitly named in restriction context.
const RESTRICT_COUNTRY_RE = /\b(?:US|USA|United States|UK|U\.K\.|United Kingdom|Canada|EU|Europe|Germany|France|Spain|Italy|Netherlands|Poland|Sweden|Norway|Denmark|Finland|Belgium|Austria|Switzerland|Ireland|Portugal|Australia|New Zealand|India|Singapore|Japan|Israel|UAE|Dubai|Qatar|Saudi Arabia|Brazil|Mexico|Argentina|Colombia|Chile|Philippines|Indonesia|Vietnam|Thailand|Malaysia|South Korea|Taiwan|Hong Kong)\b/gi

function extractRestrictions(text: string): string[] {
  if (!text) return []
  const found = new Set<string>()
  const lower = text
  const m = lower.match(RESTRICT_COUNTRY_RE)
  if (!m) return []
  for (const raw of m) {
    const norm = raw.trim()
    if (norm.length <= 3) found.add(norm.toUpperCase())
    else found.add(norm.replace(/\s+/g, ' '))
  }
  return Array.from(found).slice(0, 8)
}

// [V2] Experience level from explicit evidence: years of experience or
// seniority title. Conservative — abstains without direct evidence.
const YEARS_EXP_RE = /(\d{1,2})\s*\+?\s*(?:years?|yrs?)(?:\s+of)?(?:\s+relevant)?(?:\s+professional)?\s+(?:experience|work|exp)\b/i
const TITLE_RE = /\b(?:entry[- ]level|junior|new grad(?:uate)?|graduate|intern(?:ship)?|associate)\b|\b(?:senior|sr\.?|lead|principal|staff|head of|director|vp|vice president|chief|cto|ceo|cfo|coo)\b/i

function regexExperience(text: string): Partial<AIResp> {
  // 1) Years of experience
  const y = YEARS_EXP_RE.exec(text)
  if (y) {
    const years = Number.parseInt(y[1], 10)
    const value = years <= 2 ? "entry" : years <= 5 ? "mid" : "senior"
    return { experience_level: value, experience_confidence: 70 }
  }
  // 2) Explicit seniority title
  const t = text.toLowerCase()
  if (/\b(?:entry[- ]level|junior|new grad(?:uate)?|graduate|intern(?:ship)?)\b/i.test(t)) {
    return { experience_level: "entry", experience_confidence: 55 }
  }
  if (/\b(?:principal|staff|senior|sr\.?|lead|head of|director|vp|vice president|chief|cto|ceo|cfo|coo)\b/i.test(t)) {
    // Head-of/director/C-suite titles are senior+; keep conservative mapping.
    const value = /\b(?:head of|director|vp|vice president|chief|cto|ceo|cfo|coo)\b/i.test(t) ? "executive" : "senior"
    return { experience_level: value, experience_confidence: 55 }
  }
  return {}
}


// ─── P5: Truth-guard ────────────────────────────────────────────────
// Every claim and every evidence string must be verifiable against the
// actual source text. Unsupported claims downgrade to "unknown" with
// 0 confidence; non-verbatim evidence strings are nulled.

const TR = {
  africa: AFRICA_RE,
  // [V2] Restriction patterns extended to cover location locks and
  // authorization requirements (reduces false unknowns).
  restrict: /(?:us|u\.s\.|usa|united states|uk|u\.k\.|united kingdom|eu|canada|australia)\s+(?:only|residents? only|citizens? only)\b|\b(?:only|based) in the (?:us|usa|uk|eu|united states|united kingdom)\b|must (?:be )?(?:reside|residing|be located|be based|be resident)|work authori[sz]ation (?:in|for|required)|authorized to work in the (?:us|uk)|must be authorized|no (?:visa )?(?:sponsorship|sponsoring)|(?:green card|citizenship) required|(?:based|located|residing) in (?:the )?(?:us|usa|united states|uk|united kingdom|canada|eu|europe|germany|france|spain|italy|netherlands|poland|sweden|norway|denmark|finland|belgium|austria|switzerland|ireland|portugal|australia|new zealand|india|singapore|japan|israel|uae|dubai|qatar|saudi arabia|turkey|brazil|mexico|argentina|colombia|chile|philippines|indonesia|vietnam|thailand|malaysia|south korea|taiwan|hong kong|latam|apac)|candidates? (?:must|need|should|will) (?:be|to be) (?:based|located|residing|in)|within (?:the )?(?:us|united states|uk|canada|eu)/i,
  worldwide: GLOBAL_OUTREACH_RE,
  visaYes: /visa sponsor|sponsor(ship)? (?:is )?(?:available|offered|provided)|we (?:can )?sponsor|immigration (?:support|sponsorship)|sponsorship (?:is )?available|relocation (?:support|assistance|package)/i,
  visaNo: /no visa sponsorship|sponsorship (?:is )?not (?:available|offered)|cannot sponsor|unable to sponsor/i,
  hybrid: /\bhybrid\b|\b\d\+\s*days? a week in[- ](?:the )?office\b|\b\d+ days? (?:in|from) (?:the )?office\b|partially remote/i,
  onsite: /\bonsite\b|\bon-site\b|in[- ]office\b|not remote/i,
  tz: TZ_RE,
  senior: /\bsenior\b|\bsr\.?\s|\blead\b|\bprincipal\b|\bhead of\b|\b(?:[5-9]|1\d)\+?\s*(?:years?|yrs?)\s*(?:of )?(?:experience|exp)\b/i,
  entry: /\bentry[- ]level\b|\bjunior\b|\bnew grad(?:uate)?\b|\bintern(ship)?\b|\b[0-2]\+?\s*(?:years?|yrs?)\s*(?:of )?(?:experience|exp)\b/i,
}

function stripAll(s: string): string { return s.toLowerCase().replace(/[^a-z0-9]+/g, "") }

/** TRUE verbatim test: punctuation-insensitive contiguous containment. */
function isVerbatim(ev: string | null | undefined, pool: string): boolean {
  if (!ev) return false
  const e = stripAll(ev)
  if (e.length < 10) return false
  return stripAll(pool).includes(e)
}

function numInText(n: number | null, t: string): boolean {
  if (n == null) return false
  const v = Math.abs(n)
  const forms = [String(v), v.toLocaleString("en-US")]
  if (v % 1000 === 0) forms.push(`${v / 1000}k`)
  return forms.some(f => t.includes(f))
}

/**
 * [V3] Strip platform boilerplate that causes false positives: remote boards
 * (e.g. remoteOK) embed a generic "Regions: Worldwide, North America, Latin
 * America, Europe, Africa, Middle East, Asia, Oceania" block on EVERY posting.
 * That is platform filter UI text, not the employer's requirement — reading
 * "Africa" there produced mass false "explicit" verdicts.
 */
const REGIONS_BOILER_RE = /Regions?[^\n]{0,200}?(Worldwide|North America|Latin America|Europe|Africa|Middle East|Asia|Oceania)[\s\S]{0,400}?Countries?[:\s]/i

export function stripRegionBoilerplate(text: string): string {
  if (!text) return text
  const cleaned = text.replace(REGIONS_BOILER_RE, (m) => {
    // Keep the surrounding prose, drop only the region/country list block.
    return m.replace(/Regions?[\s\S]*?Countries?[:\s][\s\S]{0,120}/i, "")
  })
  return cleaned
}

export function enforceTruthfulness(merged: AIResp, opts: { job: Job; truth: string; jobTruth: string; hasCompanyPage: boolean }): AIResp {
  const { job, truth, jobTruth, hasCompanyPage } = opts
  const out: AIResp = { ...merged }
  const t = truth.toLowerCase()
  // [V3] Eligibility-sensitive claims (africa, visa, remote, timezone) are
  // judged ONLY against the job posting text (description + fetched job page,
  // boilerplate stripped). The company homepage may mention Africa as a
  // business region without the role being open to African applicants — it
  // must never drive eligibility. Company legitimacy still uses full truth.
  const jt = jobTruth.toLowerCase()

  // 1) Evidence strings must be real quotes — else null (never keep fabrications)
  let nulled = 0
  for (const k of ["africa_evidence","remote_evidence","salary_evidence","company_evidence","job_quality_evidence"] as const) {
    const ev = (out as any)[k] as string | null
    if (ev === "Failed") { (out as any)[k] = null; continue }
    if (ev && !isVerbatim(ev, truth)) { (out as any)[k] = null; nulled++ }
  }

  // 2) Visa: page must prove it (hostile audit: 27% precision before)
  if (out.visa_sponsorship === "available" && !TR.visaYes.test(jt)) {
    out.visa_sponsorship = "unknown"; out.visa_confidence = 0
  } else if (out.visa_sponsorship === "not_available" && !TR.visaNo.test(jt)) {
    out.visa_sponsorship = "unknown"; out.visa_confidence = 0
  }

  // Role-specific eligibility guard. Employer markets are not applicant eligibility.
  const locationVerdict = evaluateLocationPolicy(job.location, job.country, jobTruth)
  if (locationVerdict.bound) {
    out.africa_eligibility = 'restricted'
    out.africa_confidence = 0
    out.africa_evidence = roleRestriction(jobTruth)
    out.africa_reasoning = null
  } else if (out.africa_eligibility === 'explicit' && !africanHiringEvidence(jobTruth) && !AFRICA_LOCATION_RE.test(job.location || '')) {
    out.africa_eligibility = 'unknown'; out.africa_confidence = 0; out.africa_evidence = null; out.africa_reasoning = null
  } else if (out.africa_eligibility === 'likely' && !globalHiringEvidence(jobTruth) && !africanHiringEvidence(jobTruth)) {
    out.africa_eligibility = 'unknown'; out.africa_confidence = 0; out.africa_evidence = null; out.africa_reasoning = null
  }

  // The verdict must be supported by the posting. A model can be right and still
  // quote badly: measured in production, a South Africa posting came back
  // "explicit" with the evidence `South Africa | Africa` — two field fragments
  // joined by a pipe, not a contiguous sentence — so the verbatim check above
  // nulled the quote and this guard then threw away a correct answer. Recover a
  // REAL quote from the posting rather than discarding the verdict, and abstain
  // only when the posting offers no support of its own. Nothing is invented: the
  // recovered quote is a substring of the job text (or the listing's own location
  // field, labelled as such), and the confidence is capped because the model's
  // own citation had to be replaced.
  if (out.africa_eligibility === 'explicit' || out.africa_eligibility === 'likely') {
    const cited = out.africa_evidence || ''
    if (!(africanHiringEvidence(cited) || globalHiringEvidence(cited))) {
      // Deliberately narrow. Only two kinds of real support qualify:
      //   - African hiring evidence in the posting text, or
      //   - an "explicit" verdict whose listing location names an African country.
      // Generic "we hire worldwide" copy is NOT a recovery source: that is the
      // marketing-quotation path the DEUNA regression test protects, where a
      // page saying "we hire worldwide" must not authenticate eligibility.
      const africanSpan = africanHiringEvidence(jobTruth)
      const locationNamesAfrica = AFRICA_LOCATION_RE.test(job.location || '')
      const recovered =
        africanSpan ||
        (out.africa_eligibility === 'explicit' && locationNamesAfrica ? `${job.location}` : null)
      if (recovered) {
        out.africa_evidence = recovered
        out.africa_confidence = Math.min(out.africa_confidence || 50, 75)
      } else {
        out.africa_eligibility='unknown';out.africa_confidence=0;out.africa_evidence=null;out.africa_reasoning=null
      }
    }
  }

  // 4) Remote: metadata-backed stays; text-required otherwise
  if (out.remote_eligibility === "hybrid" && !TR.hybrid.test(jt)) {
    out.remote_eligibility = job.is_remote ? "fully_remote" : "unknown"
    out.remote_confidence = job.is_remote ? Math.min(out.remote_confidence, 50) : 0
    if (!job.is_remote) out.remote_evidence = null
  }
  if (out.remote_eligibility === "fully_remote") {
    if (job.is_remote) {
      if (!out.remote_evidence) {
        // [PHASE-4D] Do NOT fabricate a quote. The verdict rests on the feed's
        // is_remote flag; the evidence field stays null and the basis is
        // recorded as 'metadata' downstream so the UI labels it honestly.
        out.remote_confidence = Math.max(out.remote_confidence, 40)
      }
    } else {
      out.remote_eligibility = "unknown"; out.remote_confidence = 0; out.remote_evidence = null
    }
  }

  // 5) Company legitimacy: no fetched company page -> no prior-based claims
  if (!hasCompanyPage) {
    if (out.company_legitimacy !== "unknown") { out.company_legitimacy = "unknown"; out.company_confidence = 0 }
    out.company_evidence = null
  }

  // 6) Salary: claimed numbers must literally exist in the source
  if (out.salary_min != null || out.salary_max != null) {
    const minOk = out.salary_min == null || numInText(out.salary_min, t)
    const maxOk = out.salary_max == null || numInText(out.salary_max, t)
    if (!minOk || !maxOk) {
      out.salary_min = null; out.salary_max = null
      out.salary_currency = null; out.salary_period = null
      out.salary_is_estimated = false
      out.salary_transparency = "undisclosed"
      out.salary_confidence = 0; out.salary_evidence = null
    }
  }

  // 6b) Timezone: a stated timezone requirement must be backed by timezone
  // language in the source text — else drop it (never infer).
  if (out.timezone_requirements && !TR.tz.test(jt)) {
    out.timezone_requirements = null
  }

  // 6c) On-site claims need on-site language; metadata remote stays remote.
  if (out.remote_eligibility === "onsite" && !TR.onsite.test(jt)) {
    out.remote_eligibility = job.is_remote ? "fully_remote" : "unknown"
    out.remote_confidence = job.is_remote ? Math.min(out.remote_confidence, 50) : 0
    if (!job.is_remote) out.remote_evidence = null
  }

  // 7) Experience: only downgrade hard contradictions (junior text vs senior claim)
  if ((out.experience_level === "senior" || out.experience_level === "executive") && TR.entry.test(jt) && !TR.senior.test(jt)) {
    out.experience_level = "unknown"; out.experience_confidence = 0
  }

  // [PHASE-4C] Reasoning must explain a conclusion that EXISTS. When a
  // dimension abstained (unknown) or was downgraded to unknown by this
  // guard, its reasoning is dropped — never keep orphaned explanations.
  if (out.africa_eligibility === "unknown") out.africa_reasoning = null
  if (out.remote_eligibility === "unknown") out.remote_reasoning = null
  if (out.company_legitimacy === "unknown") out.company_reasoning = null
  if (out.experience_level === "unknown") out.experience_reasoning = null
  if (out.job_quality === "unknown") out.quality_reasoning = null
  if (out.salary_transparency === "unknown") out.salary_reasoning = null
  // Cap reasoning length (no decorative prose bloat)
  for (const k of ["africa_reasoning","remote_reasoning","salary_reasoning","company_reasoning","experience_reasoning","quality_reasoning"] as const) {
    const v = (out as any)[k]
    if (typeof v === "string" && v.length > 300) (out as any)[k] = v.slice(0, 300)
  }
  if (nulled > 0) {
    console.log(JSON.stringify({ scope: "truth_guard", event: "evidence_nulled", company: job.company, nulled }))
  }
  return out
}

// [PHASE-4D] Per-dimension evidence basis. Distinguishes genuine source data
// from AI analysis so the UI never presents scraped/static text as if it were
// Nexa Intelligence:
//   'quote'    — verbatim quote the model copied from the source text
//   'regex'    — deterministic extraction sliced from the source text
//   'metadata' — verdict backed only by ATS feed flags (is_remote/salary), no quote
//   null       — no evidence / dimension abstained
export type EvidenceBasis = { africa: string|null; remote: string|null; salary: string|null; company: string|null }
export interface ConsolidatedResult { ai: AIResp; diags: ProviderCallDiag[]; modelVersion: string; pageFetched: boolean; pageLen: number; pageStatus: number | null; aiUsed: boolean; companyPageFetched: boolean; companyPageLen: number; evidenceBasis: EvidenceBasis }

/**
 * `options.fresh` forces a real provider request, bypassing the gateway's 24h
 * success cache. Without it, re-verifying the same job inside the TTL replays the
 * previous answer and spends nothing — indistinguishable from "verified, no
 * new evidence found".
 */
export async function extractWithSingleAI(
  job: Job,
  options: { fresh?: boolean } = {},
): Promise<ConsolidatedResult> {
  const diags: ProviderCallDiag[] = []
  
  // Fetch job page and company page in parallel
  const [pageResult, companyText] = await Promise.all([
    fetchJobPage(job.apply_url, job),
    fetchCompanyPage(job),
  ])
  const pageText = pageResult.text
  const pageStatus = pageResult.status
  
  // [FIX #8] Increase description limit to 6000 chars to capture more salary/requirements info
  // [V3] Strip remote-board region boilerplate BEFORE extraction — the
  // generic "Regions: … Africa …" block caused mass false explicits.
  const combined = stripRegionBoilerplate((job.description_md + "\n\n" + pageText)).slice(0, 6000)

  // Build prompt with company context if available
  const companyContext = companyText.length > 100 
    ? `\n\nCompany website excerpt:\n${companyText.slice(0, 1000)}`
    : ""

  // P5: abstention-first prompt — models must not guess from priors.
  const prompt = `Extract intelligence from this job posting as JSON. STRICT RULES: (1) Use ONLY the provided text — never outside knowledge about the company or market. (2) For every *_evidence field, copy an EXACT quote from the text do not paraphrase, do not join fragments, do not invent sentences. (3) If the text does not directly prove a field, return "unknown" and null evidence — abstaining is correct, guessing is a violation. (4) visa_sponsorship = "available" ONLY when the text explicitly offers visa sponsorship/relocation support; otherwise "unknown". (5) company_legitimacy = "unknown" unless the provided company website text proves it. (6) africa_eligibility: "explicit" only if the role explicitly accepts applicants located in Africa or a named African country; company customers, products and business markets NEVER establish applicant eligibility; "restricted" only if the text imposes location/work-authorization limits; "likely" only if the text says worldwide/global/EMEA hiring; else "unknown". (7) *_reasoning fields: ONE short sentence (max 25 words) explaining your conclusion using SPECIFIC details from THIS posting (the actual role, location, requirements, or quoted phrase). No generic prose, no facts outside the text, and null whenever the field is unknown.\n\n` +
    `${job.title} @ ${job.company} | ${job.location||""} | ${job.country} | src=${job.source||""} | emp=${job.employment_type}\n` +
    `Salary: ${job.salary_range||""} ${job.salary_min||""}-${job.salary_max||""} ${job.salary_currency||""} | Tags: ${(job.tags||[]).join(",")}\n\n` +
    `Description:\n${combined.slice(0,5000)}${companyContext}\n\n` +
    `Return: {"africa_eligibility":"explicit|likely|restricted|unknown","africa_confidence":0,"africa_evidence":"..."|null,` +
    `"country_restrictions":[],"visa_sponsorship":"available|not_available|unknown","visa_confidence":0,` +
    `"remote_eligibility":"fully_remote|hybrid|onsite|unknown",` +
    `"remote_confidence":0,"remote_evidence":"..."|null,"timezone_requirements":"..."|null,` +
    `"salary_min":null,"salary_max":null,"salary_currency":"USD"|null,"salary_period":"year"|null,"salary_is_estimated":false,` +
    `"salary_transparency":"disclosed|estimated|undisclosed|unknown","salary_confidence":0,"salary_evidence":"..."|null,` +
    `"company_legitimacy":"verified|likely_legit|unknown|suspicious","company_confidence":0,"company_evidence":"..."|null,` +
    `"job_quality":"high|medium|low|unknown","job_quality_confidence":0,"job_quality_evidence":"..."|null,` +
    `"experience_level":"entry|mid|senior|executive|unknown","experience_confidence":0,` +
    `"required_skills":[],"transferable_skills":[],"missing_skills":[],` +
    `"hiring_urgency":"high|medium|low|unknown","hiring_urgency_confidence":0,"africa_reasoning":"..."|null,"remote_reasoning":"..."|null,"salary_reasoning":"..."|null,"company_reasoning":"..."|null,"experience_reasoning":"..."|null,"quality_reasoning":"..."|null}`

  let aiResp: AIResp = AF; let modelVersion = "no-ai-providers"; let aiUsed = false
  // [PHASE-4D] Per-dimension "did the AI supply this" tracker, set once the
  // model response is parsed. Used to classify evidence basis after the
  // truthfulness guard (which may abstain a dimension the AI had answered).
  const aiSupplied = { africa: false, remote: false, salary: false, company: false }
  const VERIFIER_SYSTEM = "You extract job intelligence ONLY from the provided text. Never use outside knowledge. Evidence fields must be EXACT quotes from the text, or null. Prefer 'unknown' whenever proof is missing. Output only JSON."
  try {
    let gw = await aiGateway({ prompt, systemInstruction: VERIFIER_SYSTEM, agentId: "verifier:consolidated", jobId: job.id, temperature: 0.2, maxTokens: 2500, bypassCache: options.fresh === true }) // [PHASE-4C] was 1400: the 30-field schema + verbatim quotes + per-dimension reasoning truncated mid-JSON, discarding reasoning and degrading rows to regex fallback
    if (gw.diag) for (const d of gw.diag) diags.push(d)
    let parsed = parseAiJson(gw.response.text)

    // [V2.1] Unusable output from the top-ranked provider is a ROUTER failure,
    // not a pipeline fallback. A fast model that returns HTTP 200 with
    // unparseable JSON (measured: gemma-2b-it-lora, 37/40 calls) must not
    // silently degrade the job to regex extraction while healthy JSON-capable
    // providers sit unused. We record the failure (cooldown + re-scoring) and
    // ask the orchestrator for ONE more routing pass.
    // Bounded: exactly one retry, and only when the first result came from a
    // single provider (fallbackChain.length === 1) — if the chain already
    // walked alternatives, another pass cannot help.
    if (!parsed && gw.fallbackChain.length === 1) {
      const provider = gw.response.provider
      const model = gw.response.model
      diags.push({
        provider, model, event: "failure", errorCode: "JSON_PARSE_FAILED",
        errorMessage: "Response did not contain parseable JSON for the structured intelligence schema",
        retryCount: 0, durationMs: gw.response.latencyMs, promptLen: prompt.length, responseLen: gw.response.text.length,
      })
      console.log(JSON.stringify({ scope: "verifier", event: "json_retry", provider, model, jobId: String(job.id).slice(0, 8) }))
      try {
        const { recordRouterFailure } = await import("../smart-router")
        recordRouterFailure(provider, "json_parse_failed: model returned unusable output for structured extraction")
      } catch {}
      try {
        // Bypass the gateway's 24h response cache by calling the orchestrator
        // directly — a retry must re-route, never replay the cached garbage.
        const { orchestrate } = await import("../orchestrator")
        const gw2 = await orchestrate({ prompt, systemInstruction: VERIFIER_SYSTEM, agentId: "verifier:consolidated", jobId: job.id, temperature: 0.2, maxTokens: 2500 })
        if (gw2.diag) for (const d of gw2.diag) diags.push(d)
        const parsed2 = parseAiJson(gw2.response.text)
        if (parsed2) {
          gw = gw2
          parsed = parsed2
        } else {
          diags.push({
            provider: gw2.response.provider, model: gw2.response.model, event: "failure", errorCode: "JSON_PARSE_FAILED",
            errorMessage: "Retry provider also returned unusable JSON — falling back to deterministic extraction",
            retryCount: 1, durationMs: gw2.response.latencyMs,
          })
        }
      } catch (e: any) { if (e?.name === 'ProviderBudgetError' || e?.name === 'PilotBudgetError') throw e; if (e?.diag && Array.isArray(e.diag)) for (const d of e.diag) diags.push(d) }
    }

    if (parsed) {
      aiResp = parsed
      modelVersion = gw.response.provider + ":" + gw.response.model
      aiUsed = true
      // [PHASE-4D] Record which dimensions the model actually answered (pre-guard).
      aiSupplied.africa = aiResp.africa_eligibility !== "unknown"
      aiSupplied.remote = aiResp.remote_eligibility !== "unknown"
      aiSupplied.salary = aiResp.salary_min != null || aiResp.salary_max != null
      aiSupplied.company = aiResp.company_legitimacy !== "unknown"
    }
  } catch (e: any) { if (e?.name === 'ProviderBudgetError' || e?.name === 'PilotBudgetError') throw e; if (e?.diag && Array.isArray(e.diag)) for (const d of e.diag) diags.push(d) }

  // Normalize confidence values: AI models return either 0-1 (fractional)
  // or 0-100 scale.  If all confidence fields are ≤ 1.0 and at least one
  // is > 0, assume 0-1 scale and multiply by 100.
  const confFields = ["africa_confidence","visa_confidence","remote_confidence","salary_confidence","company_confidence","job_quality_confidence","experience_confidence","hiring_urgency_confidence"] as const
  const allLeOne = confFields.every(f => (aiResp as any)[f] <= 1.0)
  const anyGtZero = confFields.some(f => (aiResp as any)[f] > 0)
  if (allLeOne && anyGtZero) {
    for (const f of confFields) {
      (aiResp as any)[f] = Math.round((aiResp as any)[f] * 100)
    }
  }

  // ── Regex extraction (ground truth from page text) ──
  const rxAfrica = regexAfrica(combined, job)
  const rxRemote = regexRemote(combined, job.is_remote)
  const rxSalary = regexSalary(combined, job)
  const rxCompany = regexCompany(companyText, job)
  const rxTz = regexTimezone(combined)
  const rxExp = regexExperience(combined)

  // [FIX #2] Smart merge: regex is ground truth, AI supplements
  // Start with defaults
  const merged: AIResp = { ...AF }
  
  // Apply regex first (ground truth from page)
  Object.assign(merged, rxAfrica, rxRemote, rxSalary, rxCompany, rxTz, rxExp)
  
  // AI overrides ONLY when AI returns non-unknown/non-null values
  // This ensures regex-extracted salary is preserved when AI returns null
  if (aiUsed) {
    // The model's abstention is not overwritten by an affirmative regex guess.
    {
      merged.africa_eligibility = aiResp.africa_eligibility
      merged.africa_confidence = aiResp.africa_confidence
      merged.africa_evidence = aiResp.africa_evidence
      // [V4] Union regex + AI restrictions (both are text-derived).
      merged.country_restrictions = Array.from(new Set([...(merged.country_restrictions || []), ...(aiResp.country_restrictions || [])])).slice(0, 8)
    }
    
    // Visa: always use AI value (regex doesn't extract visa)
    merged.visa_sponsorship = aiResp.visa_sponsorship
    merged.visa_confidence = aiResp.visa_confidence
    
    // Remote: AI overrides only if not "unknown"
    if (aiResp.remote_eligibility !== "unknown") {
      merged.remote_eligibility = aiResp.remote_eligibility
      merged.remote_confidence = aiResp.remote_confidence
      merged.remote_evidence = aiResp.remote_evidence
      merged.timezone_requirements = aiResp.timezone_requirements
    }
    
    // Salary: AI overrides ONLY if AI returned actual numbers
    // If AI returned null for both min/max but regex found salary, KEEP regex
    if (aiResp.salary_min != null || aiResp.salary_max != null) {
      merged.salary_min = aiResp.salary_min
      merged.salary_max = aiResp.salary_max
      merged.salary_currency = aiResp.salary_currency
      merged.salary_period = aiResp.salary_period
      merged.salary_is_estimated = aiResp.salary_is_estimated
      merged.salary_transparency = aiResp.salary_transparency
      merged.salary_confidence = aiResp.salary_confidence
      merged.salary_evidence = aiResp.salary_evidence
    }
    // If AI returned salary_transparency but no numbers, still use transparency
    if (aiResp.salary_transparency !== "unknown" && merged.salary_min == null && merged.salary_max == null) {
      merged.salary_transparency = aiResp.salary_transparency
    }
    
    // Company: AI overrides only if not "unknown"
    if (aiResp.company_legitimacy !== "unknown") {
      merged.company_legitimacy = aiResp.company_legitimacy
      merged.company_confidence = aiResp.company_confidence
      merged.company_evidence = aiResp.company_evidence
    }
    
    // Quality: always use AI (no regex for quality)
    merged.job_quality = aiResp.job_quality
    merged.job_quality_confidence = aiResp.job_quality_confidence
    merged.job_quality_evidence = aiResp.job_quality_evidence
    
    // Experience: AI overrides only if not "unknown"
    if (aiResp.experience_level !== "unknown") {
      merged.experience_level = aiResp.experience_level
      merged.experience_confidence = aiResp.experience_confidence
    }
    
    // Skills: use AI if non-empty arrays
    if (aiResp.required_skills && aiResp.required_skills.length > 0) merged.required_skills = aiResp.required_skills
    if (aiResp.transferable_skills && aiResp.transferable_skills.length > 0) merged.transferable_skills = aiResp.transferable_skills
    if (aiResp.missing_skills && aiResp.missing_skills.length > 0) merged.missing_skills = aiResp.missing_skills
    
    // Hiring urgency: AI overrides only if not "unknown"
    if (aiResp.hiring_urgency !== "unknown") {
      merged.hiring_urgency = aiResp.hiring_urgency
      merged.hiring_urgency_confidence = aiResp.hiring_urgency_confidence
    }

    // [PHASE-4C FIX] Carry the model's per-dimension reasoning through the
    // merge — it was being generated per the prompt but silently dropped
    // here, so evidence_refs.reasoning persisted null on every row. The
    // truthfulness guard below prunes reasoning for any dimension that ended
    // up unknown, so orphaned explanations can never survive.
    merged.africa_reasoning = aiResp.africa_reasoning ?? null
    merged.remote_reasoning = aiResp.remote_reasoning ?? null
    merged.salary_reasoning = aiResp.salary_reasoning ?? null
    merged.company_reasoning = aiResp.company_reasoning ?? null
    merged.experience_reasoning = aiResp.experience_reasoning ?? null
    merged.quality_reasoning = aiResp.quality_reasoning ?? null
  }

  // [V2.1] Honest fallback label: when the live page could not be fetched
  // (0 bytes) the regex evidence comes from the STORED description, not the
  // page — never emit the misleading "regex-extracted-0bytes" artifact that
  // polluted 364 production rows (and 10 on 2026-08-11).
  if (!aiUsed) {
    const hasRx = Object.keys({ ...rxAfrica, ...rxRemote, ...rxSalary, ...rxTz, ...rxExp }).length > 0
    modelVersion = hasRx
      ? (pageText.length === 0 ? "regex-extracted-from-stored-description" : "regex-extracted-" + pageText.length + "bytes")
      : "no-ai-providers"
  }
  // P5: harden all claims against the actual source text before persisting.
  // P6: evidence provenance label
  const evidenceProvenance = aiUsed ? (companyText.length >= 100 ? "company_page" : "page") : (Object.keys({...rxAfrica,...rxRemote,...rxSalary,...rxTz,...rxExp}).length > 0 ? "regex" : "ats_metadata")

  const hardened = enforceTruthfulness(merged, {
    job,
    // Full truth (incl. company page) is used for company legitimacy and
    // verbatim evidence checks…
    truth: combined + "\n" + companyText + "\n" + (job.salary_range || ""),
    // …but eligibility claims are judged against the JOB posting text only.
    jobTruth: combined + "\n" + (job.salary_range || ""),
    hasCompanyPage: companyText.length >= 100,
  })
  // [PHASE-4D] Classify the evidence basis for each dimension from the FINAL
  // (truth-guarded) values. A non-null *_evidence is source text — 'quote' when
  // the AI supplied the dimension, 'regex' when deterministic extraction did.
  // A null evidence with a feed-backed verdict is 'metadata'. Unknown abstains.
  const evidenceBasis: EvidenceBasis = {
    africa: hardened.africa_evidence ? (aiSupplied.africa ? "quote" : "regex") : null,
    remote: hardened.remote_evidence
      ? (aiSupplied.remote ? "quote" : "regex")
      : (hardened.remote_eligibility === "fully_remote" && job.is_remote ? "metadata" : null),
    salary: hardened.salary_evidence
      ? (aiSupplied.salary ? "quote" : "regex")
      : ((hardened.salary_min != null || hardened.salary_max != null) ? "metadata" : null),
    company: hardened.company_evidence ? (aiSupplied.company ? "quote" : "regex") : null,
  }
  return { ai: hardened, diags, modelVersion, pageFetched: pageText.length > 0, pageLen: pageText.length, pageStatus, aiUsed, companyPageFetched: companyText.length > 0, companyPageLen: companyText.length, evidenceBasis }
}
