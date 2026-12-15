// Reproducible Greenhouse pre-split pre-conversion script.
//
// Performs the exact conversion reported in the B1 staging verification:
//   1. Fetch the Greenhouse feed (or load from a fixture file).
//   2. Map each item through the Worker's own `mapGreenhouseJob` adapter
//      (the same code path verified by the differential parity tests).
//   3. Compute `content_hash` via `computeContentHash` (the same function
//      the Worker uses in `computeJobHashes`).
//   4. Compute `slug` via `buildJobSlug` (the same function the Worker uses).
//   5. Write each result as a JSON array `[{ job, content_hash, slug }]`
//      to the output directory, matching the exact R2 item format the
//      shadow-ingest workflow reads in preSplit mode.
//
// This script uses the Worker's adapter code — not a reimplementation —
// so the output is guaranteed to match the Worker's mapping. The parity
// test in `test/unit/ingest-preconvert-greenhouse.test.ts` verifies the
// output against the differential fixtures.
//
// Usage:
//   npx tsx scripts/pre-convert-greenhouse.ts <outputDir> [feedUrl]
//   npx tsx scripts/pre-convert-greenhouse.ts <outputDir> --fixture <path>

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import {
  mapGreenhouseJob,
  type GreenhouseJob,
} from '../src/ingest/adapters';
import { computeContentHash } from '../src/ingest/normalize';
import { buildJobSlug } from '../src/ingest/slug';

const OUTPUT_DIR = process.argv[2];
if (!OUTPUT_DIR) {
  console.error('Usage: npx tsx scripts/pre-convert-greenhouse.ts <outputDir> [feedUrl|--fixture <path>]');
  process.exit(1);
}

const FIXTURE_FLAG = '--fixture';
const fixtureIdx = process.argv.indexOf(FIXTURE_FLAG);

const SOURCE = 'greenhouse-cloudflare';
const SHADOW_PREFIX = 'shadow';
const KEY_BASE = `${SHADOW_PREFIX}/${SOURCE}`;

mkdirSync(OUTPUT_DIR, { recursive: true });

// ── Load or fetch the feed ────────────────────────────────────
let rawBytes: Uint8Array;
let feedUrl: string;

if (fixtureIdx !== -1) {
  const fixturePath = process.argv[fixtureIdx + 1];
  if (!fixturePath || !existsSync(fixturePath)) {
    console.error(`Fixture not found: ${fixturePath}`);
    process.exit(1);
  }
  rawBytes = new Uint8Array(readFileSync(fixturePath));
  feedUrl = `fixture:${fixturePath}`;
  console.log(`Loaded ${rawBytes.length} bytes from fixture ${fixturePath}`);
} else {
  feedUrl =
    process.argv[3] ??
    'https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs?content=true';
  const res = await fetch(feedUrl, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Nexa Africa Job Aggregator (pre-convert)',
    },
  });
  if (!res.ok) {
    console.error(`fetch failed: ${res.status} ${res.statusText}`);
    process.exit(1);
  }
  rawBytes = new Uint8Array(await res.arrayBuffer());
  console.log(`Fetched ${rawBytes.length} bytes from ${feedUrl}`);
}

// Save raw payload
writeFileSync(resolve(OUTPUT_DIR, 'raw'), rawBytes);

// Parse items
const rawText = new TextDecoder().decode(rawBytes);
const parsed = JSON.parse(rawText);
const items = (Array.isArray(parsed) ? parsed : parsed.jobs) as GreenhouseJob[];
if (!Array.isArray(items)) {
  console.error('Feed did not contain a JSON array or { jobs: [...] }');
  process.exit(1);
}
console.log(`Feed has ${items.length} items`);

// ── Map each item to NormalizedJob + content_hash + slug ─────
let mapped = 0;
let filtered = 0;

for (let i = 0; i < items.length; i++) {
  const job = mapGreenhouseJob(items[i], 'cloudflare', 'Cloudflare');
  if (job) {
    const content_hash = computeContentHash({
      title: job.title,
      description_md: job.description_md,
      location: job.location,
      country: job.country,
      salary_range: job.salary_range,
      is_remote: job.is_remote,
    });
    const slug = buildJobSlug(job.title, job.company, job.country);
    const result = { job, content_hash, slug };
    writeFileSync(resolve(OUTPUT_DIR, `item-${i + 1}.json`), JSON.stringify([result]));
    mapped++;
  } else {
    filtered++;
  }
}

// Write manifest
const manifest = {
  rawR2Key: `${KEY_BASE}/<instanceId>/raw`,
  itemCount: mapped,
  feedKind: 'json' as const,
  feedUrl,
  preConverted: true as const,
};
writeFileSync(resolve(OUTPUT_DIR, 'manifest.json'), JSON.stringify(manifest));

console.log(`\nPre-convert complete`);
console.log(`Output dir: ${OUTPUT_DIR}`);
console.log(`Mapped items: ${mapped}, filtered: ${filtered}`);
console.log(`Manifest: itemCount=${mapped}, preConverted=true`);
