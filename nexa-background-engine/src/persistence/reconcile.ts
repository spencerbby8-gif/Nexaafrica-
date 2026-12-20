/** Scope: normalized items handed to persistence. Not the number of raw feed entries.
 * A thrown slice may have committed before its response was lost. Never infer rollback.
 */
export interface InputCounts {
  persisted: number;
  inserted: number;
  refreshed: number;
  materiallyChanged: number;
  rejected: number;
  duplicates?: number;
  error: string | null;
}

export function reconcile(total: number, counts: InputCounts) {
  const skipped = counts.duplicates ?? 0;
  const updated = counts.materiallyChanged + counts.refreshed;
  const known = counts.inserted + updated + skipped + counts.rejected;
  const consistent = [total, counts.inserted, counts.refreshed, counts.materiallyChanged, skipped, counts.rejected, counts.persisted]
    .every(n => Number.isSafeInteger(n) && n >= 0) && counts.persisted === counts.inserted + updated && known <= total;
  // If categories overlap, do not quietly clamp the delta to zero and claim success.
  const unaccounted = consistent ? total - known : total;
  const status = !consistent ? 'inconsistent' : counts.error !== null || unaccounted > 0
    ? (counts.persisted > 0 ? 'partial' : 'unknown') : counts.rejected > 0 ? 'with_rejections' : 'accounted';
  return { status, updated, skipped, unaccounted, requiresReconciliation: !consistent || counts.error !== null || unaccounted > 0 } as const;
}
