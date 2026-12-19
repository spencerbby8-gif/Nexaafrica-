import {describe,it,expect} from 'vitest'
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
