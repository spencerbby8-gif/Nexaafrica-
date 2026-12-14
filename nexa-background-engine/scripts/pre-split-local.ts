// Pre-split the Greenhouse feed into individual item JSON files locally.
// Uploads are handled separately via wrangler r2 object put --remote.
//
// Usage: npx tsx scripts/pre-split-local.ts <instanceId> <outputDir>

import { writeFileSync, mkdirSync } from 'node:fs';

const INSTANCE_ID = process.argv[2] ?? `shadow-gh-presplit-${Date.now()}`;
const OUTPUT_DIR = process.argv[3] ?? `/tmp/gh-presplit-${INSTANCE_ID}`;
const SOURCE = 'greenhouse-cloudflare';
const FEED_URL = 'https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs?content=true';
const SHADOW_PREFIX = 'shadow';

const KEY_BASE = `${SHADOW_PREFIX}/${SOURCE}/${INSTANCE_ID}`;

mkdirSync(OUTPUT_DIR, { recursive: true });

// Fetch the feed
const res = await fetch(FEED_URL, {
  headers: { Accept: 'application/json', 'User-Agent': 'Nexa Africa Job Aggregator (pre-split)' },
});
if (!res.ok) {
  console.error(`fetch failed: ${res.status} ${res.statusText}`);
  process.exit(1);
}
const rawBytes = new Uint8Array(await res.arrayBuffer());
console.log(`Fetched ${rawBytes.length} bytes`);

// Save raw payload
writeFileSync(`${OUTPUT_DIR}/raw`, rawBytes);
console.log('Saved raw payload');

// Parse to get items
const rawText = new TextDecoder().decode(rawBytes);
const parsed = JSON.parse(rawText);
const items = Array.isArray(parsed) ? parsed : parsed.jobs;
if (!Array.isArray(items)) {
  console.error('Feed did not contain a JSON array or { jobs: [...] }');
  process.exit(1);
}
console.log(`Feed has ${items.length} items`);

// Save each item as a JSON array [item]
for (let i = 0; i < items.length; i++) {
  const itemJson = JSON.stringify([items[i]]);
  writeFileSync(`${OUTPUT_DIR}/item-${i + 1}.json`, itemJson);
}
console.log(`Saved ${items.length} item files to ${OUTPUT_DIR}`);

// Save manifest
const manifest = {
  rawR2Key: `${KEY_BASE}/raw`,
  itemCount: items.length,
  feedKind: 'json' as const,
  feedUrl: FEED_URL,
};
writeFileSync(`${OUTPUT_DIR}/manifest.json`, JSON.stringify(manifest));
console.log('Saved manifest');

console.log(`\nPre-split complete for instance ${INSTANCE_ID}`);
console.log(`Output dir: ${OUTPUT_DIR}`);
console.log(`Manifest R2 key: ${KEY_BASE}/manifest.json`);
console.log(`Item count: ${items.length}`);
