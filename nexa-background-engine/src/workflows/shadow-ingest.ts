// B1 Shadow Ingest Workflow.
//
// Manual-only authenticated shadow pipeline that runs the Worker's ingestion
// port against real feeds WITHOUT writing to Supabase. It:
//
//   1. fetch-feed       — fetches the feed URL(s) (1 external subrequest per
//                         page), stores the raw payload in R2, and locates the
//                         JSON array start (for JSON feeds) to seed the scan
//                         cursor.
//   2. scan-slice-{n}   — reads a bounded R2 range, scans for item boundaries
//                         using feed-scan.ts, maps each item through the
//                         appropriate adapter, computes content_hash + slug,
//                         and writes the slice's results to R2. Bounded by
//                         cpuBudgetMs and maxItemsPerSlice (limits.ts).
//   3. write-summary    — writes a JSON summary to R2 and returns it.
//
// Strict boundaries (enforced by design):
//   - Manual authenticated triggers only (no cron, no schedules).
//   - Zero Supabase writes — results go to the dev R2 bucket only.
//   - No AI processing, no provider calls, no CV migration.
//   - ≤ 10 ms CPU per step (sized via limits.ts cost model).
//   - ≤ 50 external subrequests per instance (only the fetch step uses them).
//   - Cloudflare Free plan only.
//
// cfSubrequests accounting: only R2 put/get operations count as Cloudflare
// subrequests. Local JavaScript scanning (scanJsonItems/scanRssItems),
// JSON.parse, adapter mapping, and hashing are NOT Cloudflare requests and are
// NOT counted. Each step's wall-clock time is recorded for CPU compliance
// evidence; actual Cloudflare CPU is measured by Workflow telemetry.

import { WorkflowEntrypoint, WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import type {
  ShadowIngestParams,
  ShadowIngestResult,
  ShadowJobResult,
  ShadowSliceResult,
  StepTiming,
} from "../types";
import type { NormalizedJob } from "../ingest/normalize";
import { resolveSliceLimits, estimateItemCpuMs, estimateScanCpuMs, assertExternalBudget, assertSliceBudget, type InstanceBudgetState, type SliceLimits } from "../ingest/limits";
import { locateJsonArrayStart, scanJsonItems, scanRssItems } from "../ingest/feed-scan";
import { mapRemotiveJob, mapRemoteOkJob, mapHimalayasJob, parseWwrItem, mapGreenhouseJob } from "../ingest/adapters";
import { computeContentHash } from "../ingest/normalize";
import { buildJobSlug } from "../ingest/slug";
import { resolveSourceEntry } from "../ingest/sources-registry";
import { makeLogger } from "../lib/log";

const SHADOW_PREFIX = "shadow";

/** Map a raw item through the correct adapter based on the source. */
function mapRawItem(
  source: string,
  raw: unknown,
  ctx: { boardSlug?: string; companyName?: string; wwrCategory?: string },
): NormalizedJob | null {
  switch (source) {
    case "remotive":
      return mapRemotiveJob(raw as Parameters<typeof mapRemotiveJob>[0]);
    case "remoteok":
      return mapRemoteOkJob(raw as Parameters<typeof mapRemoteOkJob>[0]);
    case "himalayas":
      return mapHimalayasJob(raw as Parameters<typeof mapHimalayasJob>[0]);
    case "wwr-sales":
      return parseWwrItem(raw as string, ctx.wwrCategory ?? "sales-and-marketing");
    case "greenhouse-cloudflare":
      return mapGreenhouseJob(
        raw as Parameters<typeof mapGreenhouseJob>[0],
        ctx.boardSlug ?? "cloudflare",
        ctx.companyName ?? "Cloudflare",
      );
    default:
      return null;
  }
}

/** Compute content_hash and slug for a mapped job. */
function computeJobHashes(job: NormalizedJob): { content_hash: string; slug: string } {
  const content_hash = computeContentHash({
    title: job.title,
    description_md: job.description_md,
    location: job.location,
    country: job.country,
    salary_range: job.salary_range,
    is_remote: job.is_remote,
  });
  const slug = buildJobSlug(job.title, job.company, job.country);
  return { content_hash, slug };
}

/**
 * Validate a pre-converted record before accepting it into a slice.
 * Checks that the expected fields exist with correct types, that the
 * NormalizedJob has all required fields with correct types, and that
 * content_hash and slug match the values recomputed from the job.
 *
 * Invalid records throw — the workflow fails rather than silently
 * producing a partial result. This ensures corrupt or tampered
 * pre-converted data never reaches the slice output.
 */
function validatePreConvertedRecord(
  record: unknown,
): { job: NormalizedJob; content_hash: string; slug: string } {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('pre-converted record is not an object');
  }
  const r = record as Record<string, unknown>;
  if (!('job' in r) || r.job === null || typeof r.job !== 'object' || Array.isArray(r.job)) {
    throw new Error('pre-converted record missing job field');
  }
  if (!('content_hash' in r) || typeof r.content_hash !== 'string') {
    throw new Error('pre-converted record missing content_hash field');
  }
  if (!('slug' in r) || typeof r.slug !== 'string') {
    throw new Error('pre-converted record missing slug field');
  }
  if (r.content_hash.length !== 32) {
    throw new Error(`pre-converted record content_hash length ${r.content_hash.length} ≠ 32`);
  }

  const job = r.job as NormalizedJob;

  // Validate NormalizedJob required fields and types
  const fieldErrors: string[] = [];
  const requireString = (name: string, val: unknown) => {
    if (typeof val !== 'string') fieldErrors.push(`job.${name} must be string, got ${typeof val}`);
  };
  const requireStringOrNull = (name: string, val: unknown) => {
    if (val !== null && typeof val !== 'string') fieldErrors.push(`job.${name} must be string or null, got ${typeof val}`);
  };
  const requireBoolean = (name: string, val: unknown) => {
    if (typeof val !== 'boolean') fieldErrors.push(`job.${name} must be boolean, got ${typeof val}`);
  };

  requireString('title', job.title);
  requireString('company', job.company);
  requireStringOrNull('company_logo', job.company_logo);
  requireString('description_md', job.description_md);
  requireString('apply_url', job.apply_url);
  requireString('category', job.category);
  requireStringOrNull('location', job.location);
  requireString('country', job.country);
  requireStringOrNull('salary_range', job.salary_range);
  requireBoolean('is_remote', job.is_remote);
  requireBoolean('is_open_to_africa', job.is_open_to_africa);
  requireString('posted_at', job.posted_at);
  requireString('source', job.source);
  requireString('source_id', job.source_id);
  requireStringOrNull('expires_at', job.expires_at);
  if (!Array.isArray(job.tags)) fieldErrors.push('job.tags must be array');
  // Eligibility is a string union: 'explicit' | 'likely' | 'restricted' | 'unknown'
  if (typeof job.eligibility !== 'string' || !['explicit', 'likely', 'restricted', 'unknown'].includes(job.eligibility)) {
    fieldErrors.push(`job.eligibility must be one of 'explicit'|'likely'|'restricted'|'unknown', got ${JSON.stringify(job.eligibility)}`);
  }

  if (fieldErrors.length > 0) {
    throw new Error(`pre-converted job field validation failed: ${fieldErrors.join('; ')}`);
  }

  // Recompute and compare hash and slug
  const hashes = computeJobHashes(job);
  if (r.content_hash !== hashes.content_hash) {
    throw new Error(`content_hash mismatch: stored=${r.content_hash} recomputed=${hashes.content_hash}`);
  }
  if (r.slug !== hashes.slug) {
    throw new Error(`slug mismatch: stored=${r.slug} recomputed=${hashes.slug}`);
  }

  return { job, content_hash: r.content_hash, slug: r.slug };
}

export class ShadowIngestWorkflow extends WorkflowEntrypoint<Env, ShadowIngestParams> {
  async run(event: WorkflowEvent<ShadowIngestParams>, step: WorkflowStep): Promise<ShadowIngestResult> {
    const startMs = Date.now();
    const params = event.payload;
    const env = this.env;
    const logger = makeLogger(env, (env.LOG_LEVEL ?? "info") as "info" | "warn" | "error");

    const limits: SliceLimits = resolveSliceLimits(
      params.sliceLimits as Partial<SliceLimits> | undefined,
    );
    const budget: InstanceBudgetState = {
      externalSubrequests: 0,
      cfSubrequests: 0,
      slices: 0,
    };

    // feedUrl override removed — the source registry is the sole source of
    // feed URLs. This prevents the internal endpoint from becoming an
    // unrestricted URL-fetch mechanism.
    const entry = resolveSourceEntry(params.source, {
      boardSlug: params.boardSlug,
      companyName: params.companyName,
      wwrCategory: params.wwrCategory,
    });
    const mapperCtx = {
      boardSlug: entry.boardSlug,
      companyName: entry.companyName,
      wwrCategory: entry.wwrCategory,
    };
    const instanceId = event.instanceId;
    const stepTimings: StepTiming[] = [];

    // CF subrequest accounting tracks two distinct counts:
    //   - cfSubrequestsTotal: R2 operations from SUCCESSFUL step attempts.
    //     A step's return value is only available after it succeeds.
    //   - cfSubrequestsPhysical: ALL R2 operations including those from
    //     failed step attempts that were retried. This counter is incremented
    //     before each R2 get/put inside the step callback, so failed
    //     attempts that are retried by the Workflow runtime are also counted.
    //
    // The succeeded count is deterministic (the step returns the same count
    // on each successful attempt). The physical count is NOT deterministic
    // if retries occur — it depends on the number of failed attempts.
    // The counter is therefore NOT claimed replay-safe for physical
    // request counts; only the succeeded count is replay-safe.
    let cfSubrequestsTotal = 0;
    let cfSubrequestsPhysical = 0;
    let maxCfSubrequestsPerStep = 0;

    // ── Step 1: fetch-feed ──────────────────────────────────────
    // External subrequests: one per page URL (himalayas has 5 pages).
    // For single-page feeds, store the raw payload directly. For multi-page
    // JSON feeds, fetch each page, parse the array, and concatenate into a
    // single JSON array payload so the scan logic works unchanged.
    const allUrls = entry.feedUrls ?? [entry.feedUrl];
    // In preSplit mode the Worker never makes a feed HTTP request — the raw
    // payload was uploaded to R2 by an offline script — so externalSubrequests
    // is 0 and the 50-external-subrequest guard is not consumed.
    if (!params.preSplit) {
      assertExternalBudget(budget, limits, allUrls.length);
      budget.externalSubrequests += allUrls.length;
    }

    const fetchStepStart = Date.now();
    const fetchResult = await step.do("fetch-feed", async () => {
      if (params.preSplit) {
        // Pre-split mode: the raw payload has already been split into individual
        // item JSON files in R2 by an offline script. Read the manifest instead
        // of fetching the feed. This eliminates the byte-scan overhead per step
        // for feeds whose items are too large to scan+map within 10 ms CPU.
        const preSplitId = params.preSplitInstanceId ?? instanceId;
        const manifestKey = `${SHADOW_PREFIX}/${entry.source}/${preSplitId}/manifest.json`;
        cfSubrequestsPhysical++;
        const manifestObj = await env.NEXA_OBJECTS!.get(manifestKey);
        if (!manifestObj) {
          throw new Error(`preSplit manifest not found in R2: ${manifestKey}`);
        }
        const manifest = JSON.parse(await manifestObj.text()) as {
          rawR2Key: string;
          itemCount: number;
          feedKind: "json" | "rss";
          feedUrl: string;
        };
        return {
          rawR2Key: manifest.rawR2Key,
          byteLength: 0,
          feedKind: manifest.feedKind,
          initialCursor: -1,
          preSplit: true as const,
          preSplitItemCount: manifest.itemCount,
          cfSubrequests: 1,
        };
      }

      if (allUrls.length === 1) {
        // Single-page feed — store raw payload as-is.
        const res = await fetch(allUrls[0], {
          headers: {
            Accept: entry.feedKind === "json" ? "application/json" : "application/rss+xml, application/xml",
            "User-Agent": "Nexa Africa Job Aggregator (shadow-ingest)",
          },
        });
        if (!res.ok) {
          throw new Error(`fetch ${entry.source} → ${res.status} ${res.statusText}`);
        }
        const arrayBuffer = await res.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);

        const rawR2Key = `${SHADOW_PREFIX}/${entry.source}/${instanceId}/raw`;
        cfSubrequestsPhysical++;
        await env.NEXA_OBJECTS!.put(rawR2Key, bytes, {
          httpMetadata: { contentType: "application/octet-stream" },
        });
        // 1 R2 put (raw) — counted after step success.

        let initialCursor = 0;
        if (entry.feedKind === "json") {
          const head = bytes.subarray(0, 4096);
          const loc = locateJsonArrayStart(head);
          if (!loc.ok) {
            throw new Error(`locateJsonArrayStart failed for ${entry.source}: ${loc.error}`);
          }
          initialCursor = loc.contentStart;
        }

        return {
          rawR2Key,
          byteLength: bytes.length,
          feedKind: entry.feedKind,
          initialCursor,
          cfSubrequests: 1,
        };
      }

      // Multi-page JSON feed — fetch each page, extract the items array,
      // and concatenate into a single JSON array payload.
      // Himalayas wraps its items in { jobs: [...] } — unwrap it here.
      const DECODER = new TextDecoder("utf-8");
      const allItems: unknown[] = [];
      for (const url of allUrls) {
        const res = await fetch(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": "Nexa Africa Job Aggregator (shadow-ingest)",
          },
        });
        if (!res.ok) {
          throw new Error(`fetch ${entry.source} page → ${res.status} ${res.statusText}`);
        }
        const text = DECODER.decode(new Uint8Array(await res.arrayBuffer()));
        const parsed = JSON.parse(text);
        // Unwrap { jobs: [...] } or similar envelope shapes.
        const items = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed.jobs)
            ? parsed.jobs
            : null;
        if (!items) {
          throw new Error(
            `multi-page fetch: ${entry.source} page did not contain a JSON array or { jobs: [...] }`,
          );
        }
        allItems.push(...items);
      }
      const payload = JSON.stringify(allItems);
      const payloadBytes = new TextEncoder().encode(payload);

      const rawR2Key = `${SHADOW_PREFIX}/${entry.source}/${instanceId}/raw`;
      cfSubrequestsPhysical++;
      await env.NEXA_OBJECTS!.put(rawR2Key, payloadBytes, {
        httpMetadata: { contentType: "application/octet-stream" },
      });
      // JSON array starts at byte 1 (after the opening bracket).
      // 1 R2 put (raw) — counted after step success.
      return {
        rawR2Key,
        byteLength: payloadBytes.length,
        feedKind: entry.feedKind,
        initialCursor: 1,
        cfSubrequests: 1,
      };
    });
    cfSubrequestsTotal += fetchResult.cfSubrequests;
    maxCfSubrequestsPerStep = Math.max(maxCfSubrequestsPerStep, fetchResult.cfSubrequests);
    stepTimings.push({ name: "fetch-feed", wallMs: Date.now() - fetchStepStart });

    logger.info("shadow fetch complete", {
      source: entry.source,
      bytes: fetchResult.byteLength,
      feedKind: fetchResult.feedKind,
      wallMs: stepTimings[0].wallMs,
    });

    // ── Steps 2+: scan-slice-{n} ────────────────────────────────
    let cursor = fetchResult.initialCursor;
    let totalItems = 0;
    let totalScannedBytes = 0;
    let sliceCount = 0;
    const preSplit = fetchResult.preSplit === true;

    while (true) {
      assertSliceBudget(budget, limits);
      budget.slices++;
      sliceCount++;

      const sliceStepName = `scan-slice-${sliceCount}`;
      const sliceStepStart = Date.now();

      const sliceResult: ShadowSliceResult = await step.do(
        sliceStepName,
        async () => {
          if (preSplit) {
            // Pre-split mode: read a batch of item files from R2.
            // Each slice reads up to maxItemsPerSlice items to reduce the
            // number of steps (and thus CF subrequests) for large feeds.
            const preSplitId = params.preSplitInstanceId ?? instanceId;
            const batchSize = Math.max(1, limits.maxItemsPerSlice);
            const startItem = (sliceCount - 1) * batchSize + 1;
            const endItem = Math.min(startItem + batchSize - 1, fetchResult.preSplitItemCount);

            const items: ShadowJobResult[] = [];
            let scannedBytes = 0;
            let itemBytes = 0;

            for (let n = startItem; n <= endItem; n++) {
              const itemKey = `${SHADOW_PREFIX}/${entry.source}/${preSplitId}/item-${n}.json`;
              cfSubrequestsPhysical++;
              const itemObj = await env.NEXA_OBJECTS!.get(itemKey);
              if (!itemObj) {
                throw new Error(`preSplit item not found in R2: ${itemKey}`);
              }
              const itemText = await itemObj.text();
              scannedBytes += itemText.length;
              const parsed = JSON.parse(itemText);
              // Item files are stored as [item] arrays — extract the single item.
              const rawItem = Array.isArray(parsed) ? parsed[0] : parsed;

              // Pre-converted mode: the item already contains a NormalizedJob with
              // content_hash and slug computed locally. Validate the record
              // (fields exist with correct types, hash and slug match) before
              // accepting it. Invalid records throw — the workflow fails
              // rather than silently producing a partial result.
              // Skip the adapter mapping (htmlToMarkdown is too expensive
              // for 62KB items within 10ms CPU).
              if (rawItem && typeof rawItem === 'object' && 'job' in rawItem && 'content_hash' in rawItem) {
                const validation = validatePreConvertedRecord(rawItem);
                items.push({
                  job: validation.job,
                  content_hash: validation.content_hash,
                  slug: validation.slug,
                });
              } else {
                const job = mapRawItem(entry.source, rawItem, mapperCtx);
                if (job) {
                  const hashes = computeJobHashes(job);
                  items.push({ job, content_hash: hashes.content_hash, slug: hashes.slug });
                }
              }
              // Count itemBytes only for accepted items
              const acceptedItem = items[items.length - 1];
              if (acceptedItem) {
                itemBytes += acceptedItem.job.description_md.length;
              }
            }

            // Write slice results to R2.
            let sliceWrites = 0;
            if (items.length > 0) {
              const sliceKey = `${SHADOW_PREFIX}/${entry.source}/${preSplitId}/slice-${sliceCount}.json`;
              cfSubrequestsPhysical++;
              await env.NEXA_OBJECTS!.put(sliceKey, JSON.stringify(items), {
                httpMetadata: { contentType: "application/json" },
              });
              sliceWrites = 1;
            }

            const done = sliceCount * batchSize >= fetchResult.preSplitItemCount;
            // CF subrequests = item reads + slice write (counted after step success).
            return {
              nextCursor: sliceCount + 1,
              done,
              scannedBytes,
              itemCount: items.length,
              itemBytes,
              cfSubrequests: (endItem - startItem + 1) + sliceWrites,
            };
          }

          // Read a bounded window from R2.
          const windowStart = cursor;
          const windowEnd = Math.min(fetchResult.byteLength, cursor + limits.windowBytes);
          cfSubrequestsPhysical++;
          const r2Obj = await env.NEXA_OBJECTS!.get(fetchResult.rawR2Key, {
            range: { offset: windowStart, length: windowEnd - windowStart },
          });
          if (!r2Obj) throw new Error(`raw payload not found in R2: ${fetchResult.rawR2Key}`);
          const windowBuf = new Uint8Array(await r2Obj.arrayBuffer());

          // Scan for item boundaries.
          // NOTE: scanJsonItems/scanRssItems are pure local JavaScript — they
          // are NOT Cloudflare subrequests and are NOT counted in cfSubrequests.
          const scanResult =
            fetchResult.feedKind === "json"
              ? scanJsonItems(windowBuf, windowStart, cursor, {
                  maxScanBytes: limits.maxScanBytesPerStep,
                  totalBytes: fetchResult.byteLength,
                })
              : scanRssItems(windowBuf, windowStart, cursor, {
                  maxScanBytes: limits.maxScanBytesPerStep,
                  totalBytes: fetchResult.byteLength,
                });

          if (scanResult.error) {
            throw new Error(`scan error: ${scanResult.error}`);
          }

          // Map items, bounded by CPU budget and maxItemsPerSlice.
          const DECODER = new TextDecoder("utf-8");
          const items: ShadowJobResult[] = [];
          let itemBytes = 0;
          let cpuUsed = estimateScanCpuMs(scanResult.scannedBytes);
          let nextCursor = scanResult.next;
          let done = scanResult.done;

          for (let i = 0; i < scanResult.items.length; i++) {
            const span = scanResult.items[i];
            const itemBytesRaw = span.end - span.start;
            const itemCpu = estimateItemCpuMs(itemBytesRaw, limits);

            // Stop if this item would exceed the CPU budget or item cap.
            // For RSS, span.start is the content start (after "<item>"), so
            // back up 6 bytes to the "<item>" tag so the next slice re-scans
            // from the correct position. For JSON, span.start is already the
            // "{" position.
            if (
              items.length >= limits.maxItemsPerSlice ||
              (items.length > 0 && cpuUsed + itemCpu > limits.cpuBudgetMs)
            ) {
              nextCursor = fetchResult.feedKind === "rss" ? span.start - 6 : span.start;
              done = false;
              break;
            }

            // Decode and map.
            const rawText = DECODER.decode(
              windowBuf.subarray(span.start - windowStart, span.end - windowStart),
            );
            let job: NormalizedJob | null;
            if (fetchResult.feedKind === "json") {
              job = mapRawItem(entry.source, JSON.parse(rawText), mapperCtx);
            } else {
              job = mapRawItem(entry.source, rawText, mapperCtx);
            }

            if (job) {
              const hashes = computeJobHashes(job);
              items.push({ job, content_hash: hashes.content_hash, slug: hashes.slug });
              itemBytes += job.description_md.length;
              cpuUsed += itemCpu;
            } else {
              // Item was filtered by the adapter (e.g. description < 60 chars).
              // Still count the CPU so the budget reflects actual work.
              cpuUsed += itemCpu;
            }
          }

          // If we processed all items in the window but the scanner says done,
          // the done flag is already set. If we stopped early, done is false.
          // If the scanner returned 0 items and next == cursor (window too small
          // for any item), slide forward to make progress.
          if (scanResult.items.length === 0 && scanResult.next <= cursor) {
            nextCursor = cursor + 1;
            done = false;
          }

          // Write slice results to R2.
          let sliceWrites = 0;
          if (items.length > 0) {
            const sliceKey = `${SHADOW_PREFIX}/${entry.source}/${instanceId}/slice-${sliceCount}.json`;
            cfSubrequestsPhysical++;
            await env.NEXA_OBJECTS!.put(sliceKey, JSON.stringify(items), {
              httpMetadata: { contentType: "application/json" },
            });
            sliceWrites = 1;
          }

          // CF subrequests = 1 raw window read + slice write (counted after step success).
          return {
            nextCursor,
            done,
            scannedBytes: scanResult.scannedBytes,
            itemCount: items.length,
            itemBytes,
            cfSubrequests: 1 + sliceWrites,
          };
        },
      );
      cfSubrequestsTotal += sliceResult.cfSubrequests;
      maxCfSubrequestsPerStep = Math.max(maxCfSubrequestsPerStep, sliceResult.cfSubrequests);
      stepTimings.push({ name: sliceStepName, wallMs: Date.now() - sliceStepStart });

      totalItems += sliceResult.itemCount;
      totalScannedBytes += sliceResult.scannedBytes;
      cursor = sliceResult.nextCursor;

      logger.info("shadow slice complete", {
        source: entry.source,
        slice: sliceCount,
        items: sliceResult.itemCount,
        scannedBytes: sliceResult.scannedBytes,
        done: sliceResult.done,
        wallMs: stepTimings[stepTimings.length - 1].wallMs,
      });

      if (sliceResult.done) break;
    }

    // ── Final step: write-summary ──────────────────────────────
    // The summary write itself is 1 R2 put. Include it in the total so the
    // persisted summary contains the final correct count.
    const summaryCfSubrequests = cfSubrequestsTotal + 1;
    const summary: ShadowIngestResult = {
      source: entry.source,
      feedUrl: entry.feedUrl,
      feedKind: entry.feedKind,
      instanceId,
      totalItems,
      totalScannedBytes,
      sliceCount,
      totalSteps: sliceCount + 2, // fetch + slices + summary
      externalSubrequests: budget.externalSubrequests,
      cfSubrequests: summaryCfSubrequests,
      cfSubrequestsPhysical: cfSubrequestsPhysical + 1,
      maxCfSubrequestsPerStep,
      stepTimings,
      rawR2Key: fetchResult.rawR2Key,
      summaryR2Key: `${SHADOW_PREFIX}/${entry.source}/${instanceId}/summary.json`,
      durationMs: Date.now() - startMs,
    };

    const summaryStepStart = Date.now();
    await step.do("write-summary", async () => {
      cfSubrequestsPhysical++;
      await env.NEXA_OBJECTS!.put(summary.summaryR2Key, JSON.stringify(summary), {
        httpMetadata: { contentType: "application/json" },
      });
    });
    stepTimings.push({ name: "write-summary", wallMs: Date.now() - summaryStepStart });

    logger.info("shadow ingest complete", {
      source: entry.source,
      items: totalItems,
      slices: sliceCount,
      scannedBytes: totalScannedBytes,
      durationMs: summary.durationMs,
      externalSubrequests: summary.externalSubrequests,
      cfSubrequests: summary.cfSubrequests,
      maxCfSubrequestsPerStep: summary.maxCfSubrequestsPerStep,
      totalSteps: summary.totalSteps,
    });

    return summary;
  }
}
