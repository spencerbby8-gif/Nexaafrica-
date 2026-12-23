/**
 * R2-backed storage for the edge response cache.
 *
 * The bucket is the one the Worker already declares (`CACHE_BODIES`, i.e.
 * `nexa-web-production-response-store-cache-bodies`), so this adds no new
 * infrastructure: object body = rendered bytes, `customMetadata` = the small
 * amount of state needed to answer "how old is this and for which publication".
 *
 * Every failure is swallowed on purpose. A cache that can take the site down is
 * worse than a cache that occasionally misses: on any R2 error we return
 * `null` (miss) and the request renders exactly as it did before this module
 * existed.
 */

import {
  MAX_ENTRY_BYTES,
  packHeaders,
  unpackHeaders,
  type Entry,
} from "./edge-cache";

export interface R2ObjectLike {
  text(): Promise<string>;
  customMetadata?: Record<string, string>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: string,
    options?: { customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  head?(key: string): Promise<unknown>;
}

export interface Env {
  CACHE_BODIES?: R2BucketLike;
}

const GENERATION_KEY = "edge/v1/_generation.json";
/** How long a generation read is reused inside one isolate. */
const GENERATION_TTL_MS = 20_000;
const UNWRITTEN_GENERATION = 0;

let generationMemo: { value: number; at: number } | null = null;

/**
 * The Worker entry registers the live R2 binding here on every request. Next
 * route handlers cannot receive the Worker's `env`, and whether an *object*
 * binding is mirrored onto `process.env` is an implementation detail of the
 * framework — so the rebuild endpoint reads the binding through this seam
 * instead of guessing.
 */
let registeredBucket: R2BucketLike | undefined;

export function registerCacheBucket(bucket: R2BucketLike | undefined): void {
  if (bucket) registeredBucket = bucket;
}

export function cacheBucket(): R2BucketLike | undefined {
  return registeredBucket;
}

function bytes(s: string): number {
  return s.length;
}

export async function readEntry(bucket: R2BucketLike | undefined, key: string): Promise<Entry | null> {
  if (!bucket) return null;
  try {
    const obj = await bucket.get(key);
    if (!obj) return null;
    const meta = obj.customMetadata ?? {};
    const storedAt = Number(meta.storedAt);
    const generation = Number(meta.generation);
    const status = Number(meta.status);
    const contentType = meta.contentType ?? "text/html; charset=utf-8";
    if (!Number.isFinite(storedAt) || !Number.isFinite(generation) || !Number.isFinite(status)) return null;
    const body = await obj.text();
    if (!body || bytes(body) > MAX_ENTRY_BYTES) return null;
    return {
      body,
      status,
      contentType,
      // Security headers (CSP et al.) must survive the round trip.
      headers: unpackHeaders(meta.headers),
      storedAt,
      generation,
      url: meta.url ?? "",
    };
  } catch {
    return null;
  }
}

export async function writeEntry(bucket: R2BucketLike | undefined, key: string, entry: Entry): Promise<void> {
  if (!bucket) return;
  try {
    await bucket.put(key, entry.body, {
      customMetadata: {
        storedAt: String(entry.storedAt),
        generation: String(entry.generation),
        status: String(entry.status),
        contentType: entry.contentType.slice(0, 120),
        headers: packHeaders(entry.headers ?? {}),
        url: entry.url.slice(0, 400),
      },
      httpMetadata: { contentType: entry.contentType },
    });
  } catch {
    // A failed write only costs a future miss.
  }
}

export async function readGeneration(bucket: R2BucketLike | undefined, now = Date.now()): Promise<number> {
  if (generationMemo && now - generationMemo.at < GENERATION_TTL_MS) return generationMemo.value;
  if (!bucket) return UNWRITTEN_GENERATION;
  try {
    const obj = await bucket.get(GENERATION_KEY);
    const raw = obj ? await obj.text() : "";
    const parsed = Number(JSON.parse(raw || "{}")?.generation);
    const value = Number.isFinite(parsed) && parsed > 0 ? parsed : UNWRITTEN_GENERATION;
    generationMemo = { value, at: now };
    return value;
  } catch {
    // Fail open to the last known value: an unreadable generation must not turn
    // every entry into a miss (that would be a self-inflicted stampede).
    return generationMemo?.value ?? UNWRITTEN_GENERATION;
  }
}

/**
 * Publish a new generation. Called ONLY after a weekly ingestion succeeds, so a
 * failed refresh leaves the previous snapshot live (entries keep their old
 * generation and stay fresh).
 */
export async function bumpGeneration(bucket: R2BucketLike | undefined, now = Date.now()): Promise<number> {
  const next = Math.max(now, (await readGenerationNow(bucket)) + 1);
  if (bucket) {
    try {
      await bucket.put(
        GENERATION_KEY,
        JSON.stringify({ generation: next, publishedAt: new Date(now).toISOString() }),
        { httpMetadata: { contentType: "application/json" } },
      );
    } catch {
      return generationMemo?.value ?? UNWRITTEN_GENERATION;
    }
  }
  generationMemo = { value: next, at: now };
  return next;
}

async function readGenerationNow(bucket: R2BucketLike | undefined): Promise<number> {
  if (!bucket) return generationMemo?.value ?? UNWRITTEN_GENERATION;
  try {
    const obj = await bucket.get(GENERATION_KEY);
    const parsed = Number(JSON.parse((obj ? await obj.text() : "") || "{}")?.generation);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : UNWRITTEN_GENERATION;
  } catch {
    return generationMemo?.value ?? UNWRITTEN_GENERATION;
  }
}

/** Test seam. */
export function resetGenerationMemo(): void {
  generationMemo = null;
}
