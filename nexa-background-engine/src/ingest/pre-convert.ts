// Shared Greenhouse pre-conversion logic used by both the CLI script
// (`scripts/pre-convert-greenhouse.ts`) and the test suite
// (`test/unit/ingest-preconvert-greenhouse.test.ts`).
//
// Performs the exact conversion reported in the B1 staging verification:
//   1. Map each raw Greenhouse item through the Worker's own `mapGreenhouseJob`
//      adapter (the same code path verified by differential parity tests).
//   2. Compute `content_hash` via `computeContentHash` (same function the
//      Worker uses in `computeJobHashes`).
//   3. Compute `slug` via `buildJobSlug` (same function the Worker uses).
//   4. Produce the exact R2 item format: `[{ job, content_hash, slug }]`.
//
// Output files use **consecutive mapped-item indexes** (1-based counter that
// increments only for items that pass the adapter filter). If raw items are
// filtered, the item file numbering stays consecutive — there are no gaps.
// The manifest's `itemCount` always equals the number of generated `item-*.json`
// files.

import { writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { mapGreenhouseJob, type GreenhouseJob } from './adapters';
import { computeContentHash } from './normalize';
import { buildJobSlug } from './slug';

/** A single pre-converted record in the exact R2 item format. */
export interface PreConvertedItem {
  job: import('./normalize').NormalizedJob;
  content_hash: string;
  slug: string;
}

/** Result of running the conversion over a batch of raw items. */
export interface PreConvertResult {
  /** Pre-converted records (only items that passed the adapter filter). */
  items: PreConvertedItem[];
  /** Number of raw items that were filtered out by the adapter. */
  filtered: number;
}

/** Manifest written alongside the pre-converted item files. */
export interface PreConvertManifest {
  rawR2Key: string;
  itemCount: number;
  feedKind: 'json';
  feedUrl: string;
  preConverted: true;
}

/**
 * Convert a raw Greenhouse job item to a pre-converted record
 * `{ job, content_hash, slug }` using the Worker's own adapter functions.
 * Returns `null` if the item is filtered out by `mapGreenhouseJob`.
 */
export function preConvertGreenhouseItem(
  raw: GreenhouseJob,
  boardSlug: string,
  companyName: string,
): PreConvertedItem | null {
  const job = mapGreenhouseJob(raw, boardSlug, companyName);
  if (!job) return null;
  const content_hash = computeContentHash({
    title: job.title,
    description_md: job.description_md,
    location: job.location,
    country: job.country,
    salary_range: job.salary_range,
    is_remote: job.is_remote,
  });
  const slug = buildJobSlug(job.title, job.company, job.country);
  return { job, content_hash, slug };
}

/**
 * Convert a batch of raw Greenhouse items. Returns pre-converted records
 * for items that pass the adapter, plus the count of filtered items.
 */
export function preConvertGreenhouseBatch(
  rawItems: GreenhouseJob[],
  boardSlug: string,
  companyName: string,
): PreConvertResult {
  const items: PreConvertedItem[] = [];
  let filtered = 0;
  for (const raw of rawItems) {
    const converted = preConvertGreenhouseItem(raw, boardSlug, companyName);
    if (converted) {
      items.push(converted);
    } else {
      filtered++;
    }
  }
  return { items, filtered };
}

/**
 * Generate pre-converted item files and a manifest in the output directory.
 *
 * Files are written as:
 *   <outputDir>/raw                   — raw feed payload
 *   <outputDir>/item-{n}.json         — each pre-converted record as [item]
 *   <outputDir>/manifest.json         — metadata with correct R2 paths
 *
 * `instanceId` is used to generate the correct R2 key prefix — no placeholder.
 *
 * Returns the manifest and the number of generated item files.
 */
export function generatePreConvertedFiles(
  outputDir: string,
  rawBytes: Uint8Array,
  feedUrl: string,
  instanceId: string,
  source: string,
  shadowPrefix: string,
): { manifest: PreConvertManifest; itemCount: number; filtered: number } {
  mkdirSync(outputDir, { recursive: true });

  // Save raw payload
  writeFileSync(resolve(outputDir, 'raw'), rawBytes);

  // Parse items
  const rawText = new TextDecoder().decode(rawBytes);
  const parsed = JSON.parse(rawText);
  const rawItems = (Array.isArray(parsed) ? parsed : parsed.jobs) as GreenhouseJob[];
  if (!Array.isArray(rawItems)) {
    throw new Error('Feed did not contain a JSON array or { jobs: [...] }');
  }

  // Convert all items
  const { items, filtered } = preConvertGreenhouseBatch(rawItems, 'cloudflare', 'Cloudflare');

  // Write item files with consecutive mapped-item indexes (no gaps)
  const keyBase = `${shadowPrefix}/${source}/${instanceId}`;
  for (let i = 0; i < items.length; i++) {
    const itemJson = JSON.stringify([items[i]]);
    writeFileSync(resolve(outputDir, `item-${i + 1}.json`), itemJson);
  }

  // Write manifest with correct R2 paths (no placeholder)
  const manifest: PreConvertManifest = {
    rawR2Key: `${keyBase}/raw`,
    itemCount: items.length,
    feedKind: 'json',
    feedUrl,
    preConverted: true,
  };
  writeFileSync(resolve(outputDir, 'manifest.json'), JSON.stringify(manifest));

  return { manifest, itemCount: items.length, filtered };
}

/**
 * Read back generated files from the output directory for verification.
 * Returns the manifest, the list of item file paths, and parsed items.
 */
export function readGeneratedFiles(
  outputDir: string,
): {
  manifest: PreConvertManifest;
  itemFiles: string[];
  items: PreConvertedItem[];
} {
  const manifest = JSON.parse(
    readFileSync(resolve(outputDir, 'manifest.json'), 'utf8'),
  ) as PreConvertManifest;

  // Read all item-*.json files in order
  const files = readdirSync(outputDir)
    .filter((f) => /^item-\d+\.json$/.test(f))
    .sort((a, b) => {
      const na = parseInt(a.replace('item-', '').replace('.json', ''));
      const nb = parseInt(b.replace('item-', '').replace('.json', ''));
      return na - nb;
    });

  const items: PreConvertedItem[] = [];
  for (const f of files) {
    const arr = JSON.parse(readFileSync(resolve(outputDir, f), 'utf8'));
    items.push(arr[0] as PreConvertedItem);
  }

  return { manifest, itemFiles: files, items };
}
