import {describe,it,expect} from 'vitest'
import { readFileSync } from 'node:fs'
import {indexable,jobPosting,contentDate} from '@/lib/jobs/indexing'
import {publication,observationLabel} from '@/lib/jobs/dates'
import {isPublicJob} from '@/lib/jobs/public-policy'
import type {Job} from '@/lib/types'
const now = Date.parse('2026-12-19T12:00:00Z')
const role = {title:'Support',company:'Example',source:'himalayas',source_id:'himalayas:one',slug:'support-example',
  is_remote:true,is_open_to_africa:true,is_active:true,eligibility:'explicit',location:'Morocco',
  posted_at:'2026-12-10T13:00:00Z',created_at:'2026-12-12T14:00:00Z',last_seen_at:'2026-12-19T11:00:00Z',
  description_md:'Remote role based in Morocco. Work with the distributed team to resolve requests and document resolutions for our customers. '.repeat(3),
  employment_type:'unknown',apply_url:'https://example.org/jobs/1'} as Job

describe('source evidence and indexing',()=>{
  it('bounds sitemap staleness and forbids request-time job lastmod',()=>{
    for(const file of ['app/sitemaps/shared.ts','app/sitemaps.xml/route.ts']) {
      const code=readFileSync(file,'utf8')
      expect(code).toContain('must-revalidate')
      expect(code).not.toContain('stale-while-revalidate')
    }
    expect(readFileSync('app/sitemaps/shared.ts','utf8')).toContain('SITEMAP_REVALIDATE_SECONDS = 300')
    const changed={...role, materially_changed_at:role.created_at}
    expect(contentDate(changed,now)).toEqual(contentDate({...changed,last_seen_at:role.posted_at},now))
    expect(jobPosting({...changed,expires_at:new Date(now).toISOString()},now)).toBeNull()
    expect(jobPosting({...role,duplicate_of:'parent'},now)).toBeNull()
  })
  it('respects role geography over generic remote culture without rejecting flexible hours',()=>{
    const worldwide={...role,source:'weworkremotely',location:'Worldwide',expires_at:'2027-01-15',eligibility:'likely' as const}
    for (const restriction of ['We are looking for a **Regional Director**based in Germany.', 'Located in EST or CST']) {
      expect(isPublicJob({...worldwide,description_md:`${restriction} Remote, Global Culture. We hire worldwide.`},false,now)).toBe(false)
    }
    expect(isPublicJob({...worldwide,description_md:'We hire worldwide. Take calls during US Eastern business hours.'},false,now)).toBe(true)
  })
  it('never invents salary, type, dates, or applicant countries',()=>{
    const schema=jobPosting(role,now)!
    expect(schema.description.length).toBeGreaterThan(300)
    expect(schema.applicantLocationRequirements).toEqual([{'@type':'Country',name:'Morocco'}])
    for(const key of ['baseSalary','employmentType','validThrough']) expect(schema).not.toHaveProperty(key)
    expect(jobPosting({...role,location:'Worldwide'},now)).toBeNull()
    const fallback={...role,posted_at:role.created_at}
    expect(publication(fallback,now)).toBeNull()
    expect(jobPosting(fallback,now)).toBeNull()
    expect(contentDate(role,now)).toBeUndefined()
  })
  it('withdraws duplicate, suppressed and expired rows; limits observation grace',()=>{
    expect(isPublicJob(role,false,now)).toBe(true)
    for(const delta of [{duplicate_of:'parent'},{moderation_status:'suppressed'},{expires_at:new Date(now).toISOString()},{location:'United States'}]) expect(isPublicJob({...role,...delta},false,now)).toBe(false)
    expect(isPublicJob(role,false,now+3*86400000)).toBe(true)
    expect(observationLabel(role.last_seen_at,now+3*86400000)).toContain('overdue')
    expect(indexable(role,now+8*86400000)).toBe(false)
    expect(isPublicJob(role,false,now+15*86400000)).toBe(false)
    expect(indexable({...role,description_md:''},now)).toBe(false)
  })
})
