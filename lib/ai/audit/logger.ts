export interface AuditLog {
  id?: string
  decision: string
  evidence: string[]
  model: string
  confidence: number | null
  action: string
  timestamp: string
  jobId?: string
  userId?: string
  version: number
}

/**
 * Audit Log — records every decision, evidence set, model used, confidence, action taken, timestamp
 * Makes every AI decision traceable
 */
export async function logAudit(entry: Omit<AuditLog, "timestamp" | "version"> & { timestamp?: string }) {
  const log: AuditLog = {
    ...entry,
    timestamp: entry.timestamp || new Date().toISOString(),
    version: 1,
  }

  // A transport result isn't a moderation decision. Do not retain prompts, CVs or model output.
  if (!log.jobId) return log
  try {
    const { createServiceClient } = await import('@/lib/supabase/service')
    const {error}=await createServiceClient().from('ai_pipeline_trace').insert({
      job_id: log.jobId, event: 'gateway_result', model: log.model,
      detail: {action:log.action,version:log.version},
    })
    if(error)throw error
  } catch {
    console.error(JSON.stringify({scope:'ai_gateway',event:'audit_write_failed'}))
  }
  return log
}
