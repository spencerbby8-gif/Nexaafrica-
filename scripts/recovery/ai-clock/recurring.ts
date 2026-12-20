/** Private runner only. Invoke with tsx every minute. The database, not the
 * scheduler, limits the total to two jobs and four model requests per UTC day. */
import { createHash } from 'node:crypto'
import { createServiceClient } from '../../../lib/supabase/service'
import { processAIQueue } from '../../../lib/ai/engine'
import { ProviderBudget } from '../../../lib/ai/provider-budget'
import { PROVIDER_ENV_KEYS } from '../../../lib/ai/provider-env'
import { withPilotBudget } from '../../../lib/ai/request-budget'
import { dueQueueFilter, hasAttemptsLeft } from '../../../lib/ai/queue-eligibility'
import { admit } from '../../../lib/ai/admission'

const ref = 'kvqldixbjdtrdfsxbdgz'
const prefix = 'recovery-cycle:'
function slotId(day: string, slot: number) {
  const h = createHash('sha256').update(`${prefix}${ref}:${day}:${slot}`).digest('hex')
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`
}
async function tick() {
  const env = process.env
  if (env.NEXA_CLOCK !== 'staging' || env.NEXT_PUBLIC_SUPABASE_URL !== `https://${ref}.supabase.co` ||
      !env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID || !env.SUPABASE_SERVICE_ROLE_KEY ||
      PROVIDER_ENV_KEYS.some(k => k !== 'CLOUDFLARE_API_TOKEN' && env[k])) throw Error('configuration')
  const claims = JSON.parse(Buffer.from(env.SUPABASE_SERVICE_ROLE_KEY.split('.')[1], 'base64url').toString())
  if (claims.ref !== ref || claims.role !== 'service_role') throw Error('project')
  const db = createServiceClient()
  const now = new Date()
  const day = now.toISOString().slice(0,10)
  const slots = [slotId(day,0),slotId(day,1)]
  // Recover only our allowlisted, timed-out jobs. Never reset an unrelated
  // collector's lease or restore a spent model reservation.
  const cutoff = new Date(+now-1800000).toISOString()
  const stale = await db.from('ai_pilot_runs').select('id,created_at,job_ids')
    .like('label',`${prefix}%`).eq('status','active').lt('created_at',cutoff).limit(2)
  if (stale.error) throw Error('pilot recovery')
  for (const run of stale.data) {
    const stuck = await db.from('ai_processing_queue').select('id,started_at,attempts,max_attempts')
      .in('job_id',run.job_ids).eq('status','processing').gte('started_at',run.created_at).limit(1)
    if (stuck.error) throw Error('lease check')
    const item = stuck.data[0]
    if (item) {
      if (Date.parse(item.started_at) >= Date.parse(cutoff)) return 'busy'
      const retry = hasAttemptsLeft(item)
      const reset = await db.from('ai_processing_queue').update({
        status:retry?'pending':'failed',started_at:null,outcome:retry?'retry_scheduled':'processing_failed',
        error:'Staging clock lease expired',next_retry_at:retry?new Date(+now+120000).toISOString():null,
        completed_at:retry?null:now.toISOString(),
      }).eq('id',item.id).eq('status','processing').eq('started_at',item.started_at).select('id').single()
      if (reset.error) throw Error('lease changed')
    }
    const closed = await db.from('ai_pilot_runs').update({status:'closed'}).eq('id',run.id).eq('status','active')
    if (closed.error) throw Error('pilot close')
  }
  const active = await db.from('ai_pilot_runs').select('id').eq('status','active').limit(1)
  if (active.error) throw Error('active check')
  if (active.data.length) return 'busy'
  const used = await db.from('ai_pilot_runs').select('id,created_at').in('id',slots)
  if (used.error) throw Error('daily check')
  const id = slots.find(s => !used.data.some(r => r.id === s))
  if (!id) return 'daily cap'
  if (used.data.some(r => +now-Date.parse(r.created_at)<60000)) return 'cooldown'
  const candidates = await db.from('ai_processing_queue')
    .select('job_id,attempts,max_attempts,jobs!inner(*)').or(dueQueueFilter()).eq('jobs.is_active',true)
    .eq('jobs.is_open_to_africa',true).eq('jobs.is_remote',true)
    .order('priority',{ascending:false}).order('created_at').order('id').limit(50)
  if (candidates.error) throw Error('queue read')
  const candidate = candidates.data.find(row => hasAttemptsLeft(row) && !Array.isArray(row.jobs) && admit(row.jobs).admitted)
  if (!candidate) return 'no eligible candidate in window'
  const job = candidate.job_id
  const lease = await db.from('ai_pilot_runs').insert({id,label:prefix+day,job_ids:[job],max_requests:2})
  if (lease.error?.code === '23505') return 'duplicate'
  if (lease.error) throw Error('pilot insert')
  let reconciled = false
  try {
    const result = await withPilotBudget(id,()=>processAIQueue(1,{
      jobIds:[job],maxRecords:1,maintenance:false,fresh:true,budget:new ProviderBudget(2),
    }))
    const queue = await db.from('ai_processing_queue').select('status,outcome').eq('job_id',job).single()
    const requests = await db.from('ai_model_requests').select('outcome,provider').eq('run_id',id)
    const pilot = await db.from('ai_pilot_runs').select('requests_reserved').eq('id',id).single()
    if (queue.error || requests.error || pilot.error || requests.data.length !== pilot.data.requests_reserved ||
        requests.data.some(r=>r.provider!=='cloudflare' || r.outcome==='reserved')) throw Error('accounting')
    reconciled = queue.data.status !== 'processing'
    console.log('cycle',result.claimed,queue.data.status,queue.data.outcome,requests.data.length)
    if (result.claimed !== 1 || result.failed || queue.data.status !== 'completed' || queue.data.outcome !== 'persisted' ||
        !requests.data.some(r=>r.outcome==='success')) throw Error('not persisted')
    const intelligence = await db.from('job_ai_intelligence').select('model_version').eq('job_id',job).single()
    if (intelligence.error || !intelligence.data.model_version?.startsWith('cloudflare:')) throw Error('missing result')
    return 'persisted'
  } finally {
    if (reconciled) {
    const close = await db.from('ai_pilot_runs').update({status:'closed'}).eq('id',id).select('id').single()
    if (close.error) throw Error('close failed')
    }
  }
}
async function schedule() {
  const watch = process.argv.includes('--watch')
  do {
    const state = await tick()
    console.log('Staging clock:',state)
    if (!watch) return
    // Never overlap cycles. Sleep through the rest of an exhausted UTC day.
    const wait = state === 'daily cap' ? 86400000 - (Date.now() % 86400000) + 1000
      : state === 'no eligible candidate in window' ? 3600000 : 61000
    await new Promise(resolve=>setTimeout(resolve,wait))
  } while (watch)
}
schedule().catch(()=>{
  console.error('Staging cycle did not verify; inspect queue, pilot and request ledger')
  process.exitCode=1
})
