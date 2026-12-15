// Pre-converted record validation for the B1 shadow ingest workflow.
//
// This module exports `validatePreConvertedRecord` — the production
// validator used by the Worker to accept or reject pre-converted item
// records before they enter a slice. It is in its own module so it can
// be imported and tested directly without spinning up the full workflow.
//
// In preSplit mode, EVERY item must pass this validator. There is no
// fallback to adapter mapping — invalid records fail the workflow.

import type { NormalizedJob } from "./normalize";
import { computeContentHash } from "./normalize";
import { buildJobSlug } from "./slug";
import type { EmploymentType } from "./types";

export interface ValidatedRecord {
  job: NormalizedJob;
  content_hash: string;
  slug: string;
}

/**
 * Validate a pre-converted record before accepting it into a slice.
 *
 * Checks that:
 *   - The record is an object (not null, not array)
 *   - Required wrapper fields exist with correct types: `job`, `content_hash`, `slug`
 *   - `content_hash` is a 32-character string
 *   - The NormalizedJob has all required fields with correct types
 *   - `content_hash` and `slug` match the values recomputed from the job
 *
 * Invalid records throw — the workflow fails rather than silently
 * producing a partial result. This ensures corrupt or tampered
 * pre-converted data never reaches the slice output.
 */
export function validatePreConvertedRecord(
  record: unknown,
): ValidatedRecord {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("pre-converted record is not an object");
  }
  const r = record as Record<string, unknown>;

  // Wrapper-level validation
  if (!("job" in r) || r.job === null || typeof r.job !== "object" || Array.isArray(r.job)) {
    throw new Error("pre-converted record missing job field");
  }
  if (!("content_hash" in r) || typeof r.content_hash !== "string") {
    throw new Error("pre-converted record missing content_hash field");
  }
  if (!("slug" in r) || typeof r.slug !== "string") {
    throw new Error("pre-converted record missing slug field");
  }
  if (r.content_hash.length !== 32) {
    throw new Error(`pre-converted record content_hash length ${r.content_hash.length} ≠ 32`);
  }

  const job = r.job as NormalizedJob;

  // NormalizedJob field validation
  const fieldErrors: string[] = [];
  const requireString = (name: string, val: unknown) => {
    if (typeof val !== "string") fieldErrors.push(`job.${name} must be string, got ${typeof val}`);
  };
  const requireStringOrNull = (name: string, val: unknown) => {
    if (val !== null && typeof val !== "string") fieldErrors.push(`job.${name} must be string or null, got ${typeof val}`);
  };
  const requireBoolean = (name: string, val: unknown) => {
    if (typeof val !== "boolean") fieldErrors.push(`job.${name} must be boolean, got ${typeof val}`);
  };

  requireString("title", job.title);
  requireString("company", job.company);
  requireStringOrNull("company_logo", job.company_logo);
  requireString("description_md", job.description_md);
  requireString("apply_url", job.apply_url);
  requireString("category", job.category);
  requireStringOrNull("location", job.location);
  requireString("country", job.country);
  requireStringOrNull("salary_range", job.salary_range);
  requireBoolean("is_remote", job.is_remote);
  requireBoolean("is_open_to_africa", job.is_open_to_africa);
  // posted_at is nullable in NormalizedJob (source may not expose a date)
  requireStringOrNull("posted_at", job.posted_at);
  requireString("source", job.source);
  requireString("source_id", job.source_id);
  requireStringOrNull("expires_at", job.expires_at);
  // employment_type must be one of the EmploymentType union values
  const EMPLOYMENT_TYPES: readonly EmploymentType[] = [
    'full_time', 'part_time', 'contract', 'freelance',
    'consultant', 'temporary', 'internship', 'unknown',
  ]
  if (typeof job.employment_type !== "string" || !EMPLOYMENT_TYPES.includes(job.employment_type as EmploymentType)) {
    fieldErrors.push(`job.employment_type must be one of ${EMPLOYMENT_TYPES.join('|')}, got ${JSON.stringify(job.employment_type)}`);
  }
  if (!Array.isArray(job.tags)) {
    fieldErrors.push("job.tags must be array");
  } else {
    // tags must be an array of strings
    for (let i = 0; i < job.tags.length; i++) {
      if (typeof job.tags[i] !== "string") {
        fieldErrors.push(`job.tags[${i}] must be string, got ${typeof job.tags[i]}`);
      }
    }
  }
  // Eligibility is a string union: 'explicit' | 'likely' | 'restricted' | 'unknown'
  if (typeof job.eligibility !== "string" || !["explicit", "likely", "restricted", "unknown"].includes(job.eligibility)) {
    fieldErrors.push(`job.eligibility must be one of 'explicit'|'likely'|'restricted'|'unknown', got ${JSON.stringify(job.eligibility)}`);
  }

  if (fieldErrors.length > 0) {
    throw new Error(`pre-converted job field validation failed: ${fieldErrors.join("; ")}`);
  }

  // Recompute and compare hash and slug
  const content_hash = computeContentHash({
    title: job.title,
    description_md: job.description_md,
    location: job.location,
    country: job.country,
    salary_range: job.salary_range,
    is_remote: job.is_remote,
  });
  const slug = buildJobSlug(job.title, job.company, job.country);
  if (r.content_hash !== content_hash) {
    throw new Error(`content_hash mismatch: stored=${r.content_hash} recomputed=${content_hash}`);
  }
  if (r.slug !== slug) {
    throw new Error(`slug mismatch: stored=${r.slug} recomputed=${slug}`);
  }

  return { job, content_hash: r.content_hash, slug: r.slug };
}

/**
 * Recompute content_hash and slug from a NormalizedJob and compare
 * against the stored values. Returns true if they match, false otherwise.
 * Used by the workflow after field-level validation passes.
 */
export function verifyRecordHashes(
  record: unknown,
  computeHashes: (job: NormalizedJob) => { content_hash: string; slug: string },
): boolean {
  if (record === null || typeof record !== "object") return false;
  const r = record as Record<string, unknown>;
  if (!r.job || typeof r.job !== "object") return false;
  const hashes = computeHashes(r.job as NormalizedJob);
  if (r.content_hash !== hashes.content_hash) return false;
  if (r.slug !== hashes.slug) return false;
  return true;
}

/**
 * Extract the single record from a preSplit item file.
 *
 * The documented format is a JSON array containing exactly one record:
 * `[{ job, content_hash, slug }]`.
 *
 * This function enforces that format strictly:
 *   - Rejects plain objects (not wrapped in an array)
 *   - Rejects empty arrays (`[]`)
 *   - Rejects multi-record arrays (length > 1) — never silently discards
 *     extra records; the workflow must fail instead
 *
 * Returns the single record element for downstream validation.
 */
export function extractPreSplitItem(parsed: unknown): unknown {
  if (!Array.isArray(parsed)) {
    throw new Error(
      `preSplit item must be a JSON array with exactly one record, got ${parsed === null ? "null" : typeof parsed}`,
    );
  }
  if (parsed.length !== 1) {
    throw new Error(
      `preSplit item must contain exactly one record, got ${parsed.length}`,
    );
  }
  return parsed[0];
}
