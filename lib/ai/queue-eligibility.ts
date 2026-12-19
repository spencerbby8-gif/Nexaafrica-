/** Shared by targeted preflight, selection and the conditional update. */
export function dueQueueFilter(now = new Date().toISOString()) {
  return `and(status.eq.pending,next_retry_at.is.null),and(status.in.(pending,failed),next_retry_at.lte.${now})`
}

export function hasAttemptsLeft(row: { attempts: number; max_attempts: number | null }) {
  return Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts < (row.max_attempts ?? 4)
}
