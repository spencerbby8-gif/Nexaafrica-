import type { ShadowIngestResult } from '../types'

// Only a completed, audited parent may issue the next cursor. A caller can
// select the parent, never supply an arbitrary object path or byte offset.
export function resumePage(parent: ShadowIngestResult, source: string, parentId: string, now: number) {
  const next = parent.continuation
  const prefix = `shadow/${source}/`
  if (!next || parent.instanceId !== parentId || parent.source !== source || (!parent.truncatedByRecordCap && !parent.pausedForRequestBudget) ||
      !parent.supabase?.runRecorded || parent.supabase.error || parent.supabase.reconciliation?.status !== 'accounted' || parent.codeChangedMidRun ||
      !parent.rawR2Key.startsWith(prefix) || !/^[a-zA-Z0-9_-]+\/raw$/.test(parent.rawR2Key.slice(prefix.length)) ||
      !Number.isSafeInteger(next.cursor) || next.cursor <= 0 || !Number.isSafeInteger(next.bytes) || next.cursor >= next.bytes ||
      !Number.isSafeInteger(next.fetchedAt) || next.fetchedAt > now || now-next.fetchedAt > 86400000) {
    throw new Error('Invalid, stale or incomplete feed continuation')
  }
  return { initialCursor:next.cursor, byteLength:next.bytes, rawR2Key:parent.rawR2Key, fetchedAt:next.fetchedAt }
}

export function redirectTarget(origin:string, location:string|null) {
  if (!location) throw new Error('Missing redirect target')
  const next=new URL(location,origin)
  if(next.protocol!=='https:' || next.origin!==new URL(origin).origin || next.username || next.password) throw new Error('Unregistered feed origin')
  return next.href
}
export function retryDelay(value:string|null,now:number){
  if(!value)return 60000
  const wait=/^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-now
  return Number.isFinite(wait)?Math.max(60000,wait):60000
}

// One separate audit write, plus one spare. Never trust an oversized deployment setting.
export function pageWriteBudget(feedRequests: number, configured?: string) {
  const available = 50 - feedRequests - 2
  if (!Number.isSafeInteger(feedRequests) || feedRequests < 0 || available < 1) {
    throw new Error('No database request budget after feed fetch')
  }
  return Math.min(available, Math.max(1, Number.parseInt(configured ?? '40', 10) || 40))
}
