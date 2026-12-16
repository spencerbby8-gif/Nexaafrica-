/**
 * Source-vocabulary bridge between the Worker registry and the database.
 *
 * These two namespaces are NOT the same, and conflating them silently breaks
 * deduplication:
 *
 *   - `jobs.source` holds a bare FAMILY: `remotive`, `remoteok`, `himalayas`,
 *     `weworkremotely`, `greenhouse` (verified against production, 4,552
 *     greenhouse / 4,038 himalayas / 1,372 remoteok / 1,040 weworkremotely /
 *     61 remotive rows). `source_id` is itself namespaced (`remotive:1185979`),
 *     so the uniqueness constraint `UNIQUE NULLS NOT DISTINCT (source, source_id)`
 *     is keyed on the FAMILY.
 *   - `ingest_runs.source` holds a LABEL: `remotive:api`, `remoteok:api`,
 *     `himalayas:api`, `weworkremotely:rss`, `recruitee:channable`, `lever:spotify`.
 *   - The Worker's registry key is a third thing again: `wwr-sales`,
 *     `greenhouse-cloudflare`.
 *
 * Writing the registry key into `jobs.source` would create a brand-new source
 * value ('wwr-sales'), so every production row for the same job would still
 * count as unseen and be re-inserted under a duplicate identity. Writing the
 * family into `ingest_runs.source` would make Worker runs invisible to the
 * existing per-source dashboards. Both are silent data-quality failures, so the
 * mapping is declared here, in one place, and unit-tested.
 */

/** Family value that `jobs.source` must receive, per Worker registry key. */
const FAMILY_BY_REGISTRY_KEY: Record<string, string> = {
  remotive: "remotive",
  remoteok: "remoteok",
  himalayas: "himalayas",
  "wwr-sales": "weworkremotely",
  "greenhouse-cloudflare": "greenhouse",
};

/**
 * Label that `ingest_runs.source` must receive, per Worker registry key.
 *
 * `greenhouse:cloudflare` follows the app's `${ats}:${slug}` convention used by
 * every ATS row in production (e.g. `recruitee:channable`, `lever:spotify`); the
 * greenhouse board in this registry is `cloudflare`. The other four values are
 * read directly from production `ingest_runs` rows.
 */
const RUNS_LABEL_BY_REGISTRY_KEY: Record<string, string> = {
  remotive: "remotive:api",
  remoteok: "remoteok:api",
  himalayas: "himalayas:api",
  "wwr-sales": "weworkremotely:rss",
  "greenhouse-cloudflare": "greenhouse:cloudflare",
};

export class UnknownSourceVocabularyError extends Error {
  readonly kind = "source_vocabulary" as const;
  constructor(message: string) {
    super(message);
    this.name = "UnknownSourceVocabularyError";
  }
}

/**
 * `jobs.source` for a slice. Taken from the normalised jobs themselves — the
 * adapters already emit the DB family, which makes them the authority rather
 * than this table. A mixed-family slice is rejected: the dedup query is scoped
 * to one family, and silently querying the wrong one would mis-report every
 * insert as new.
 */
export function jobsSourceFor(inputs: { job: { source: string } }[]): string {
  if (inputs.length === 0) return "";
  const first = inputs[0].job.source;
  if (!first) {
    throw new UnknownSourceVocabularyError("normalised job is missing `source`");
  }
  for (const i of inputs) {
    if (i.job.source !== first) {
      throw new UnknownSourceVocabularyError(
        `slice mixes job families ('${first}' and '${i.job.source}'); persist one source per call`,
      );
    }
  }
  return first;
}

/** `ingest_runs.source` label for a Worker registry entry. */
export function ingestRunLabelFor(entry: { source: string }): string {
  const label = RUNS_LABEL_BY_REGISTRY_KEY[entry.source];
  if (!label) {
    throw new UnknownSourceVocabularyError(
      `no ingest_runs label mapped for Worker source '${entry.source}'`,
    );
  }
  return label;
}

/** Registry key -> family. Used by tests to keep the two maps honest. */
export function familyForRegistryKey(key: string): string {
  const f = FAMILY_BY_REGISTRY_KEY[key];
  if (!f) {
    throw new UnknownSourceVocabularyError(`no jobs.source family mapped for '${key}'`);
  }
  return f;
}

export const KNOWN_REGISTRY_KEYS = Object.keys(FAMILY_BY_REGISTRY_KEY);
