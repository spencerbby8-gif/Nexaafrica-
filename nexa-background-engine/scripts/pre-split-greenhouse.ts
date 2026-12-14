// Pre-split the Greenhouse feed into individual item JSON files and upload
// them to the staging R2 bucket. This is used when the Greenhouse items are
// too large (up to 62 KB HTML) to scan+map within the 10 ms Cloudflare
// Workflows CPU per-step limit.
//
// Uploads:
//   shadow/greenhouse-cloudflare/{instanceId}/raw                  — raw payload
//   shadow/greenhouse-cloudflare/{instanceId}/item-{n}.json        — each item as [item]
//   shadow/greenhouse-cloudflare/{instanceId}/manifest.json         — metadata
//
// Usage: npx tsx scripts/pre-split-greenhouse.ts <instanceId>

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const INSTANCE_ID = process.argv[2] ?? `shadow-gh-presplit-${Date.now()}`;
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN!;
const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID!;
const R2_BUCKET = 'nexa-dev-objects';
const SOURCE = 'greenhouse-cloudflare';
const FEED_URL = 'https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs?content=true';
const SHADOW_PREFIX = 'shadow';

const KEY_BASE = `${SHADOW_PREFIX}/${SOURCE}/${INSTANCE_ID}`;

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

// Upload raw payload
await uploadR2(`${KEY_BASE}/raw`, rawBytes, 'application/octet-stream');
console.log('Uploaded raw payload');

// Parse to get items
const rawText = new TextDecoder().decode(rawBytes);
const parsed = JSON.parse(rawText);
const items = Array.isArray(parsed) ? parsed : parsed.jobs;
if (!Array.isArray(items)) {
  console.error('Feed did not contain a JSON array or { jobs: [...] }');
  process.exit(1);
}
console.log(`Feed has ${items.length} items`);

// Upload each item as a JSON array [item]
let uploaded = 0;
for (let i = 0; i < items.length; i++) {
  const itemJson = JSON.stringify([items[i]]);
  const key = `${KEY_BASE}/item-${i + 1}.json`;
  await uploadR2(key, new TextEncoder().encode(itemJson), 'application/json');
  uploaded++;
  if (uploaded % 50 === 0) console.log(`  Uploaded ${uploaded}/${items.length} items`);
}
console.log(`Uploaded ${uploaded} item files`);

// Upload manifest
const manifest = {
  rawR2Key: `${KEY_BASE}/raw`,
  itemCount: items.length,
  feedKind: 'json' as const,
  feedUrl: FEED_URL,
};
await uploadR2(`${KEY_BASE}/manifest.json`, new TextEncoder().encode(JSON.stringify(manifest)), 'application/json');
console.log('Uploaded manifest');

console.log(`\nPre-split complete for instance ${INSTANCE_ID}`);
console.log(`Manifest key: ${KEY_BASE}/manifest.json`);
console.log(`Item count: ${items.length}`);

async function uploadR2(key: string, bytes: Uint8Array, contentType: string) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/r2/objects/${R2_BUCKET}/${key}`;
  const r = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${CF_TOKEN}`,
      'Content-Type': contentType,
    },
    body: bytes,
  });
  if (!r.ok) {
    const err = await r.text();
    console.error(`R2 upload failed for ${key}: ${r.status} ${err}`);
    throw new Error(`R2 upload failed for ${key}`);
  }
}
