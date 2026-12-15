// Upload pre-converted Greenhouse files to staging R2.
//
// Reads the manifest from the output directory, then uploads:
//   - raw payload
//   - all item-*.json files (using the consecutive indexes from the manifest)
//   - manifest.json
//
// Uses the direct wrangler binary for reliability (parallel wrangler uploads
// are unreliable — see session notes). Runs sequentially at ~4s/file.
//
// Usage:
//   npx tsx scripts/upload-preconverted.ts <outputDir> [instanceId]
//
// The instanceId in the manifest's R2 paths must match the instanceId passed
// to the trigger. If not provided, the script reads it from the manifest.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const OUTPUT_DIR = process.argv[2];
if (!OUTPUT_DIR) {
  console.error('Usage: npx tsx scripts/upload-preconverted.ts <outputDir> [instanceId]');
  process.exit(1);
}

const R2_BUCKET = 'nexa-dev-objects';
const WRANGLER_BIN = resolve(process.cwd(), 'node_modules/.bin/wrangler');

// Read manifest
const manifest = JSON.parse(readFileSync(resolve(OUTPUT_DIR, 'manifest.json'), 'utf8'));
const keyBase = manifest.rawR2Key.replace(/\/raw$/, ''); // shadow/greenhouse-cloudflare/{instanceId}

console.log(`R2 key base: ${keyBase}`);
console.log(`Item count: ${manifest.itemCount}`);

// Find all item files (consecutive indexes)
const itemFiles = readdirSync(OUTPUT_DIR)
  .filter((f) => /^item-\d+\.json$/.test(f))
  .sort((a, b) => {
    const na = parseInt(a.replace('item-', '').replace('.json', ''));
    const nb = parseInt(b.replace('item-', '').replace('.json', ''));
    return na - nb;
  });

console.log(`Found ${itemFiles.length} item files`);

// Verify count matches manifest
if (itemFiles.length !== manifest.itemCount) {
  console.error(`ERROR: manifest itemCount (${manifest.itemCount}) != item files (${itemFiles.length})`);
  process.exit(1);
}

let uploaded = 0;
let failed = 0;

// Upload raw
const rawPath = resolve(OUTPUT_DIR, 'raw');
const rawR2Key = `${keyBase}/raw`;
const rawResult = spawnSync(
  WRANGLER_BIN,
  ['r2', 'object', 'put', `${R2_BUCKET}/${rawR2Key}`, '--env', 'staging', '--remote', '-f', rawPath],
  { stdio: 'pipe', timeout: 60000 },
);
if (rawResult.status === 0) {
  console.log(`Uploaded raw → ${rawR2Key}`);
  uploaded++;
} else {
  console.error(`Failed to upload raw: ${rawResult.stderr?.toString()}`);
  failed++;
}

// Upload manifest
const manifestPath = resolve(OUTPUT_DIR, 'manifest.json');
const manifestR2Key = `${keyBase}/manifest.json`;
const manifestResult = spawnSync(
  WRANGLER_BIN,
  ['r2', 'object', 'put', `${R2_BUCKET}/${manifestR2Key}`, '--env', 'staging', '--remote', '-f', manifestPath],
  { stdio: 'pipe', timeout: 60000 },
);
if (manifestResult.status === 0) {
  console.log(`Uploaded manifest → ${manifestR2Key}`);
  uploaded++;
} else {
  console.error(`Failed to upload manifest: ${manifestResult.stderr?.toString()}`);
  failed++;
}

// Upload each item file
for (const f of itemFiles) {
  const itemPath = resolve(OUTPUT_DIR, f);
  const itemR2Key = `${keyBase}/${f}`;
  const result = spawnSync(
    WRANGLER_BIN,
    ['r2', 'object', 'put', `${R2_BUCKET}/${itemR2Key}`, '--env', 'staging', '--remote', '-f', itemPath],
    { stdio: 'pipe', timeout: 60000 },
  );
  if (result.status === 0) {
    uploaded++;
    if (uploaded % 50 === 0) console.log(`  Uploaded ${uploaded}/${itemFiles.length + 2} files...`);
  } else {
    console.error(`Failed to upload ${f}: ${result.stderr?.toString()}`);
    failed++;
  }
}

console.log(`\nUpload complete: ${uploaded} uploaded, ${failed} failed`);
if (failed > 0) process.exit(1);
