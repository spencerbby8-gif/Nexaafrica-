// Fast R2 upload using wrangler binary with controlled parallelism.
// Uploads raw, manifest, and all item files to staging R2.

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';

const OUTPUT_DIR = process.argv[2];
const INSTANCE_ID = process.argv[3] ?? 'shadow-gh-staging-run1';
if (!OUTPUT_DIR) {
  console.error('Usage: node scripts/upload-preconverted-parallel.mjs <outputDir> [instanceId]');
  process.exit(1);
}

const R2_BUCKET = 'nexa-dev-objects';
const WRANGLER_BIN = resolve(process.cwd(), 'node_modules/.bin/wrangler');
const KEY_BASE = `shadow/greenhouse-cloudflare/${INSTANCE_ID}`;

// Read manifest
const manifest = JSON.parse(readFileSync(resolve(OUTPUT_DIR, 'manifest.json'), 'utf8'));
console.log(`Instance: ${INSTANCE_ID}`);
console.log(`R2 key base: ${KEY_BASE}`);
console.log(`Manifest itemCount: ${manifest.itemCount}`);

// Find all item files
const itemFiles = readdirSync(OUTPUT_DIR)
  .filter((f) => /^item-\d+\.json$/.test(f))
  .sort((a, b) => {
    const na = parseInt(a.replace('item-', '').replace('.json', ''));
    const nb = parseInt(b.replace('item-', '').replace('.json', ''));
    return na - nb;
  });

console.log(`Found ${itemFiles.length} item files`);
if (itemFiles.length !== manifest.itemCount) {
  console.error(`ERROR: manifest itemCount (${manifest.itemCount}) != item files (${itemFiles.length})`);
  process.exit(1);
}

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('CLOUDFLARE_API_TOKEN not set');
  process.exit(1);
}

// Build upload tasks
const tasks = [];
tasks.push({ file: resolve(OUTPUT_DIR, 'raw'), key: `${KEY_BASE}/raw` });
tasks.push({ file: resolve(OUTPUT_DIR, 'manifest.json'), key: `${KEY_BASE}/manifest.json` });
for (const f of itemFiles) {
  tasks.push({ file: resolve(OUTPUT_DIR, f), key: `${KEY_BASE}/${f}` });
}

console.log(`Total files to upload: ${tasks.length}`);

// Upload with controlled parallelism (8 concurrent)
const CONCURRENCY = 8;
let uploaded = 0;
let failed = 0;
let nextIdx = 0;

async function uploadOne(task) {
  const result = await new Promise((resolve) => {
    const proc = spawn(
      WRANGLER_BIN,
      ['r2', 'object', 'put', `${R2_BUCKET}/${task.key}`, '--env', 'staging', '--remote', '-f', task.file],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: '/tmp/nexa-wrangler-home', CLOUDFLARE_API_TOKEN: token } },
    );
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', (code) => {
      resolve(code === 0);
    });
  });
  return result;
}

async function worker() {
  while (nextIdx < tasks.length) {
    const idx = nextIdx++;
    const task = tasks[idx];
    const ok = await uploadOne(task);
    if (ok) {
      uploaded++;
      if (uploaded % 50 === 0) console.log(`  Uploaded ${uploaded}/${tasks.length}...`);
    } else {
      failed++;
      console.error(`  FAILED: ${task.key}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

console.log(`\nUpload complete: ${uploaded} uploaded, ${failed} failed`);
if (failed > 0) process.exit(1);
