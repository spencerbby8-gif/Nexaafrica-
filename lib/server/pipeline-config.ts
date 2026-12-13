/**
 * Read-only configuration preflight for the pipeline (ingest + AI) routes.
 *
 * The failure mode this exists to make visible: when `SUPABASE_SERVICE_ROLE_KEY`
 * is absent, `createServiceClient()` throws *before* any source is attempted.
 * The cron invocation then produces zero `ingest_runs` rows and no AI trace
 * rows — indistinguishable from "the schedule never fired". A structured 503
 * naming the missing variable turns that silence into a diagnosable error.
 *
 * Nothing here reads or writes a secret; it only reports presence/absence.
 */
import { PROVIDER_ENV_KEYS } from '@/lib/ai/provider-env'

export type PipelinePreflight = {
  ok: boolean
  missing: string[]
  configured: {
    cronSecret: boolean
    ingestToken: boolean
    serviceClient: boolean
    providerKeys: string[]
    providerCount: number
  }
}

/** A secret counts as configured only when it is a non-empty string. */
function present(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

export function pipelinePreflight(): PipelinePreflight {
  const cronSecret = present(process.env.CRON_SECRET)
  const ingestToken = present(process.env.INGEST_TOKEN)
  const serviceClient = present(process.env.NEXT_PUBLIC_SUPABASE_URL) && present(process.env.SUPABASE_SERVICE_ROLE_KEY)
  const providerKeys = PROVIDER_ENV_KEYS.filter((key) => present(process.env[key]))
  const missing: string[] = []
  if (!cronSecret) missing.push('CRON_SECRET')
  if (!ingestToken) missing.push('INGEST_TOKEN')
  if (!present(process.env.NEXT_PUBLIC_SUPABASE_URL)) missing.push('NEXT_PUBLIC_SUPABASE_URL')
  if (!present(process.env.SUPABASE_SERVICE_ROLE_KEY)) missing.push('SUPABASE_SERVICE_ROLE_KEY')
  if (providerKeys.length === 0) missing.push('* (no AI provider API key)')
  return {
    ok: cronSecret && ingestToken && serviceClient && providerKeys.length > 0,
    missing,
    configured: {
      cronSecret,
      ingestToken,
      serviceClient,
      providerKeys,
      providerCount: providerKeys.length,
    },
  }
}

/**
 * The specific precondition for "can this route reach the database at all".
 * Used by ingest/AI routes that must fail before touching a source.
 */
export function serviceClientConfigured(): boolean {
  return present(process.env.NEXT_PUBLIC_SUPABASE_URL) && present(process.env.SUPABASE_SERVICE_ROLE_KEY)
}
