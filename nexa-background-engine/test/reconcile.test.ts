import { describe, expect, it } from 'vitest';
import { reconcile } from '../src/persistence/reconcile';

const empty = { persisted: 0, inserted: 0, refreshed: 0, materiallyChanged: 0, rejected: 0, error: null };
describe('normalized input reconciliation', () => {
  it.each([[144, 98, 158], [31, 100, 269]])('retains known outcomes on subrequest exhaustion (%i + %i)', (inserted, refreshed, remainder) => {
    const input = { ...empty, inserted, refreshed, persisted: inserted + refreshed, error: 'subrequest limit' };
    const result = reconcile(400, input);
    expect(result).toEqual({ status: 'partial', updated: refreshed, skipped: 0, unaccounted: remainder, requiresReconciliation: true });
    expect(reconcile(400, input)).toEqual(result);
  });
  it('does not imply rollback after ambiguous transport failure', () => {
    expect(reconcile(2, { ...empty, error: 'response lost' })).toMatchObject({ status: 'unknown', unaccounted: 2 });
  });
  it('distinguishes updates, duplicates, rejections and inserts', () => {
    expect(reconcile(6, { ...empty, inserted: 1, refreshed: 1, materiallyChanged: 1, persisted: 3, duplicates: 2, rejected: 1 }))
      .toEqual({ status: 'with_rejections', updated: 2, skipped: 2, unaccounted: 0, requiresReconciliation: false });
  });
  it('blocks double counted outcomes and missing slices even without explicit errors', () => {
    expect(reconcile(1, { ...empty, inserted: 1, persisted: 1, rejected: 1 }).status).toBe('inconsistent');
    expect(reconcile(1, empty).requiresReconciliation).toBe(true);
  });
});
