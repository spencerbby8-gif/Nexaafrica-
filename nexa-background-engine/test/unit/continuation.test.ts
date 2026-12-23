import {expect,it} from 'vitest'
import {pageWriteBudget,redirectTarget,resumePage,retryDelay} from '../../src/ingest/continuation'
import type {ShadowIngestResult} from '../../src/types'
const parent={source:'wwr-sales',instanceId:'parent',rawR2Key:'shadow/wwr-sales/root/raw',supabase:{runRecorded:true,error:null,reconciliation:{status:'accounted',requiresReconciliation:false,updated:3,skipped:0,unaccounted:0}},truncatedByRecordCap:true,continuation:{cursor:45,bytes:90,fetchedAt:100}} as ShadowIngestResult
it('can only continue recent audited snapshots from the same source',()=>{
  expect(resumePage(parent,'wwr-sales','parent',101).initialCursor).toBe(45)
  expect(()=>resumePage(parent,'remoteok','parent',101)).toThrow()
  expect(()=>resumePage(parent,'wwr-sales','parent',86400101)).toThrow()
  expect(()=>resumePage({...parent,codeChangedMidRun:true},'wwr-sales','parent',101)).toThrow()
})
it('bounds redirects to the same HTTPS origin and respects Retry-After',()=>{
  expect(redirectTarget('https://example.org/rss','/jobs')).toBe('https://example.org/jobs')
  expect(()=>redirectTarget('https://example.org/rss','//elsewhere.example/')).toThrow()
  expect(retryDelay('125',0)).toBe(125000)
  expect(retryDelay('Thu, 01 Jan 1970 00:02:00 GMT',0)).toBe(120000)
})

it('reserves the audit and resumes only fully accounted budget stops',()=>{
  expect(pageWriteBudget(5,'400')).toBe(43)
  expect(pageWriteBudget(0,'20')).toBe(20)
  expect(()=>pageWriteBudget(49,'400')).toThrow()
  const stopped={...parent,truncatedByRecordCap:false,pausedForRequestBudget:true}
  expect(resumePage(stopped,'wwr-sales','parent',101).initialCursor).toBe(45)
  expect(()=>resumePage({...stopped,supabase:{...parent.supabase!,reconciliation:undefined}},'wwr-sales','parent',101)).toThrow()
})

it('refuses both a failed audit and persistence errors carried inside a successful step',()=>{
  for(const delta of [{runRecorded:false},{error:'Too many subrequests'}]){
    expect(()=>resumePage({...parent,supabase:{...parent.supabase!,...delta}},'wwr-sales','parent',101)).toThrow()
  }
})
it('keeps WWR and Greenhouse under the free request ceiling even at former settings',()=>{
  for(const old of ['57','71','300','400']) for(let feeds=1;feeds<=3;feeds++){
    expect(pageWriteBudget(feeds,old)+feeds+2).toBeLessThanOrEqual(50)
  }
})
it('429 responses do not cause immediate retries on missing or expired dates',()=>{
  for(const header of [null,'0','invalid','Thu, 01 Jan 1970 00:00:00 GMT']) expect(retryDelay(header,1000)).toBe(60000)
})
