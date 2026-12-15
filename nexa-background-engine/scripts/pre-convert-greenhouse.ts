// Reproducible Greenhouse pre-split pre-conversion CLI script.
//
// Uses the shared conversion logic in `src/ingest/pre-convert.ts` (the same
// functions the test suite exercises). Generates:
//   <outputDir>/raw                   — raw feed payload
//   <outputDir>/item-{n}.json         — each pre-converted record as [item]
//   <outputDir>/manifest.json         — metadata with correct R2 paths
//
// Item files use consecutive mapped-item indexes (no gaps from filtered items).
// The manifest's itemCount always equals the number of generated item files.
//
// Usage:
//   npx tsx scripts/pre-convert-greenhouse.ts <outputDir> [instanceId] [feedUrl]
//   npx tsx scripts/pre-convert-greenhouse.ts <outputDir> [instanceId] --fixture <path>

import { existsSync, readFileSync } from 'node:fs';
import {
  generatePreConvertedFiles,
} from '../src/ingest/pre-convert';

const OUTPUT_DIR = process.argv[2];
const INSTANCE_ID = process.argv[3] ?? `shadow-gh-preconvert-${Date.now()}`;
const FIXTURE_FLAG = '--fixture';
const fixtureIdx = process.argv.indexOf(FIXTURE_FLAG);

if (!OUTPUT_DIR) {
  console.error('Usage: npx tsx scripts/pre-convert-greenhouse.ts <outputDir> [instanceId] [feedUrl|--fixture <path>]');
  process.exit(1);
}

const SOURCE = 'greenhouse-cloudflare';
const SHADOW_PREFIX = 'shadow';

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
    process.argv[4] ??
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

// ── Generate pre-converted files ─────────────────────────────
const { manifest, itemCount, filtered } = generatePreConvertedFiles(
  OUTPUT_DIR,
  rawBytes,
  feedUrl,
  INSTANCE_ID,
  SOURCE,
  SHADOW_PREFIX,
);

console.log(`\nPre-convert complete`);
console.log(`Output dir: ${OUTPUT_DIR}`);
console.log(`Instance ID: ${INSTANCE_ID}`);
console.log(`Mapped items: ${itemCount}, filtered: ${filtered}`);
console.log(`Manifest itemCount: ${manifest.itemCount}`);
console.log(`Raw R2 key: ${manifest.rawR2Key}`);

const keyBase = manifest.rawR2Key.replace(/\/raw$/, '');
console.log(`\nTo upload to staging R2:`);
console.log(`  npx wrangler r2 object put "nexa-dev-objects/${manifest.rawR2Key}" --env staging --remote -f ${OUTPUT_DIR}/raw`);
console.log(`  npx wrangler r2 object put "nexa-dev-objects/${keyBase}/manifest.json" --env staging --remote -f ${OUTPUT_DIR}/manifest.json`);
console.log(`  # Then upload each item-N.json to "nexa-dev-objects/${keyBase}/item-N.json"`);
