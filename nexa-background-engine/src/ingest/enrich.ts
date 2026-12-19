/**
 * Port of `enrichIntelligence` from the app's `lib/ingest/run.ts:30`.
 *
 * The app computes the intelligence/salary/employment_type columns inside the
 * ingest loop, immediately before the upsert. `src/ingest/intelligence.ts` is
 * already a verified port of `lib/intelligence.ts` (see
 * test/unit/ingest-parity.test.ts), so this file only ports the thin glue that
 * turns a NormalizedJob into the column values — it does not re-implement the
 * extraction engine.
 */

import {
  extractIntelligence,
  formatSalary,
  type JobIntelligence,
} from "./intelligence";
import type { NormalizedJob } from "./normalize";
import type { EmploymentType } from "./types";

export interface EnrichedIntelligence {
  intelligence: JobIntelligence;
  salary_range: string | null;
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string | null;
  salary_period: string | null;
  employment_type: EmploymentType;
}

export function enrichIntelligence(job: NormalizedJob): EnrichedIntelligence {
  const intelligence = extractIntelligence(
    {
      title: job.title,
      description: job.description_md,
      location: job.location,
      tags: job.tags,
    },
    // Same rule as the app: trust an explicit adapter-provided type over
    // free-text inference, but only when it is confident (not 'unknown').
    job.employment_type && job.employment_type !== "unknown"
      ? job.employment_type
      : null,
  );
  const s = intelligence.salary;
  return {
    intelligence,
    // Preserve any adapter salary text; otherwise use the engine's formatting.
    salary_range: job.salary_range ?? formatSalary(s),
    salary_min: s?.min ?? null,
    salary_max: s?.max ?? null,
    salary_currency: s?.currency ?? null,
    salary_period: s?.period ?? null,
    employment_type: intelligence.employment_type,
  };
}
