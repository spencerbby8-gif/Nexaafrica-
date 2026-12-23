import { AsyncLocalStorage } from 'node:async_hooks'
import { activeProviderBudget } from './provider-budget'
import { assertMonthlyBudget, MonthlyBudgetExceededError, type BudgetLedgerClient } from './monthly-budget'
import { randomUUID } from 'node:crypto'
const context = new AsyncLocalStorage<{runId:string;queue?:boolean}>()
export class PilotBudgetError extends Error { constructor() {super('Pilot request budget unavailable or exhausted');this.name='PilotBudgetError'} }
export function withPilotBudget<T>(runId:string,work:()=>Promise<T>):Promise<T> {return context.run({runId},work)}
// A pilot already has an operator-defined job allowlist and a durable cap.
export function withQueueLedger<T>(work: () => Promise<T>): Promise<T> {
  return context.getStore() ? work() : context.run({ runId: randomUUID(), queue: true }, work)
}

export async function reserveModelRequest(input:{jobId?:string;provider:string;model:string;agentId:string}) {
  const id = randomUUID(), scope = context.getStore()
  if (!scope) return { id, runId: null }
  try {
    if (!input.jobId) throw new Error('missing job')
    const { createServiceClient } = await import('@/lib/supabase/service')
    const client = createServiceClient()
    // Monthly ceiling BEFORE the atomic daily reservation: the daily cap alone
    // still allows limit x 31 in a month. Queue scope only — a pilot carries
    // its own explicit max_requests cap.
    if (scope.queue) await assertMonthlyBudget(client as unknown as BudgetLedgerClient)
    const { data, error } = await client.rpc(scope.queue ? 'reserve_queue_request' : 'reserve_pilot_request', {
      p_run_id: scope.runId, p_request_id: id, p_job_id: input.jobId,
      p_provider: input.provider, p_model: input.model, p_agent_id: input.agentId,
    })
    if (error || data !== id) throw new Error('unconfirmed reservation')
    return { id, runId: scope.queue ? id : scope.runId }
  } catch (error) {
    if (!scope.queue) throw new PilotBudgetError()
    activeProviderBudget()?.release()
    // A deliberate monthly-ceiling refusal keeps its identity: callers (and
    // metrics) must be able to tell "we hit the hard budget" apart from
    // "the ledger could not be read".
    if (error instanceof MonthlyBudgetExceededError) throw error
    throw Object.assign(new Error('Queue provider budget unavailable or exhausted'), { name: 'ProviderBudgetError' })
  }
}
export async function finishModelRequest(reservation:{id:string;runId:string|null},outcome:'success'|'failure',errorType?:string) {
 if(!reservation.runId)return
 try {
 const {createServiceClient}=await import('@/lib/supabase/service')
 const {error}=await createServiceClient().from('ai_model_requests').update({outcome,finished_at:new Date().toISOString(),error_type:errorType||null}).eq('id',reservation.id)
 if(error)throw error
 } catch { console.error(JSON.stringify({scope:'request_ledger',event:'outcome_write_failed',requestId:reservation.id})) }
 // Reservation remains counted even when outcome recording fails.
}
