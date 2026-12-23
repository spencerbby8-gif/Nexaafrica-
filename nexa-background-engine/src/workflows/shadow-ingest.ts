import { verifyReceiptObject } from "../persistence/receipt-object";
import { pageWriteBudget, redirectTarget, resumePage, retryDelay } from '../ingest/continuation';
import { resolveLimits as runtimeLimits } from "../lib/config";
// B1 Shadow Ingest Workflow.
//
// Scheduled and authenticated shadow pipeline that runs the Worker's ingestion
// port against real feeds with database writes disabled by default. It:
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
//   - R2 only unless the persistence guard explicitly authorizes a Supabase project.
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
import { resolveSliceLimits, estimateItemCpuMs, estimateScanCpuMs, assertExternalBudget, assertSliceBudget, truncateToRecordCap, envRecordCap, type InstanceBudgetState, type SliceLimits } from "../ingest/limits";
import { locateJsonArrayStart, scanJsonItems, scanRssItems } from "../ingest/feed-scan";
import { mapRemotiveJob, mapRemoteOkJob, mapHimalayasJob, parseWwrItem, mapGreenhouseJob } from "../ingest/adapters";
import { computeContentHash } from "../ingest/normalize";
import { buildJobSlug } from "../ingest/slug";
import { resolveSourceEntry } from "../ingest/sources-registry";
import { reconcile } from "../persistence/reconcile";
import { createPersistenceSink } from "../persistence/sink";
import { initialReceipts, type Receipt } from "../persistence/supabase";
import type { SliceDbCounters } from "../types";
import { makeLogger, type LogContext } from "../lib/log";
import { validatePreConvertedRecord, extractPreSplitItem } from "../ingest/pre-split-validate";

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


export class ShadowIngestWorkflow extends WorkflowEntrypoint<Env, ShadowIngestParams> {
  async run(event: WorkflowEvent<ShadowIngestParams>, step: WorkflowStep): Promise<ShadowIngestResult> {
    const startMs = Date.now();
    const params = event.payload;
    if (!params || typeof params.source !== "string" || !params.source.trim()) {
      throw new Error("A registered ingestion source is required before fetching");
    }
    const env = this.env;
    const logger = makeLogger(env, (env.LOG_LEVEL ?? "info") as "info" | "warn" | "error");

    // Precedence for the record ceiling: explicit run params >
    // INGEST_MAX_RECORDS_PER_SOURCE (staging/prod parity with the app) > default 400.
    const limits: SliceLimits = resolveSliceLimits({
      maxRecordsPerSource: envRecordCap(env.INGEST_MAX_RECORDS_PER_SOURCE),
      ...(params.sliceLimits as Partial<SliceLimits> | undefined),
    });
    limits.maxRecordsPerSource = Math.min(limits.maxRecordsPerSource, envRecordCap(env.INGEST_MAX_RECORDS_PER_SOURCE) ?? 400);
    const retry = { retries: { limit: Math.min(5, Math.floor(runtimeLimits(env).maxStepRetries)), delay: 60000, backoff: "exponential" as const } };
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
    if (!params.preSplit && !params.continueFrom) {
      assertExternalBudget(budget, limits, allUrls.length);
      budget.externalSubrequests += allUrls.length;
    }

    const fetchStepStart = Date.now();
    const fetchResult = await step.do("fetch-feed", retry, async () => {
      if (params.continueFrom) {
        const parent=params.continueFrom;
        if(params.preSplit || !/^[a-zA-Z0-9_-]{1,100}$/.test(parent) || parent===instanceId || params.boardSlug || params.companyName || params.wwrCategory) throw new Error('Invalid continuation request');
        const previous=await env.NEXA_OBJECTS!.get(`${SHADOW_PREFIX}/${entry.source}/${parent}/summary.json`);
        if(!previous)throw new Error('Parent summary unavailable');
        const page=resumePage(JSON.parse(await previous.text()),entry.source,parent,Date.now());
        cfSubrequestsPhysical++;
        return {...page,feedKind:entry.feedKind,buildId:env.BUILD_ID??'unknown',cfSubrequests:1,redirects:0};
      }
      let redirects=0;
      const fetchedAt=Date.now();
      async function fetchPage(url:string,init:RequestInit){
        for(let hops=0;;hops++){
          const response=await fetch(url,{...init,redirect:'manual',signal:AbortSignal.timeout(15000)});
          if(![301,302,303,307,308].includes(response.status))return response;
          await response.body?.cancel();
          if(hops>=2)throw new Error('Feed redirect ceiling');
          url=redirectTarget(url,response.headers.get('Location'));
          assertExternalBudget(budget,limits,++redirects);
        }
      }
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
          buildId: env.BUILD_ID ?? "unknown",
          feedKind: manifest.feedKind,
          initialCursor: -1,
          preSplit: true as const,
          preSplitItemCount: manifest.itemCount,
          cfSubrequests: 1, redirects, fetchedAt,
        };
      }

      if (allUrls.length === 1) {
        // Single-page feed — store raw payload as-is.
        const res = await fetchPage(allUrls[0], {
          redirect: "manual",
          headers: {
            Accept: entry.feedKind === "json" ? "application/json" : "application/rss+xml, application/xml",
            "User-Agent": "Nexa Africa Job Aggregator (shadow-ingest)",
          },
        });
        if (res.status===429 && retryDelay(res.headers.get('Retry-After'),Date.now())>60000) {
          return {stop:`Rate limited: defer source for ${retryDelay(res.headers.get('Retry-After'),Date.now())}ms`};
        }
        if (res.status>=400 && res.status<500 && ![408,429].includes(res.status)) return {stop:`Permanent feed failure: HTTP ${res.status}`};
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
          buildId: env.BUILD_ID ?? "unknown",
          feedKind: entry.feedKind,
          initialCursor,
          cfSubrequests: 1, redirects, fetchedAt,
        };
      }

      // Multi-page JSON feed — fetch each page, extract the items array,
      // and concatenate into a single JSON array payload.
      // Himalayas wraps its items in { jobs: [...] } — unwrap it here.
      const DECODER = new TextDecoder("utf-8");
      const allItems: unknown[] = [];
      for (const url of allUrls) {
        const res = await fetchPage(url, {
          redirect: "manual",
          headers: {
            Accept: "application/json",
            "User-Agent": "Nexa Africa Job Aggregator (shadow-ingest)",
          },
        });
        if (res.status===429 && retryDelay(res.headers.get('Retry-After'),Date.now())>60000) {
          return {stop:`Rate limited: defer source for ${retryDelay(res.headers.get('Retry-After'),Date.now())}ms`};
        }
        if (res.status>=400 && res.status<500 && ![408,429].includes(res.status)) return {stop:`Permanent feed failure: HTTP ${res.status}`};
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
        buildId: env.BUILD_ID ?? "unknown",
        feedKind: entry.feedKind,
        initialCursor: 1,
        cfSubrequests: 1, redirects, fetchedAt,
      };
    });
    if ('stop' in fetchResult) throw new Error(fetchResult.stop);
    budget.externalSubrequests += fetchResult.redirects ?? 0;
    cfSubrequestsTotal += fetchResult.cfSubrequests;
    maxCfSubrequestsPerStep = Math.max(maxCfSubrequestsPerStep, fetchResult.cfSubrequests);
    stepTimings.push({ name: "fetch-feed", wallMs: Date.now() - fetchStepStart });
    // Carried out of the fetch step so the summary can detect a mid-run deploy.
    const startBuildId = fetchResult.buildId ?? "unknown";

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
    let receiptSteps = 0;
    // Records accepted so far, used to enforce maxRecordsPerSource across slices.
    let acceptedRecords = 0;
    let truncatedByRecordCap = false;
    const preSplit = fetchResult.preSplit === true;

    // Supabase persistence (Stage 3). Disabled unless PERSIST_TO_SUPABASE is on and
    // both secrets are bound; then the run is R2-only exactly as before, so the
    // integration is reversible without a redeploy.
    const writeBudget = pageWriteBudget(budget.externalSubrequests, env.INGEST_DB_MAX_REQUESTS);
    let pausedForRequestBudget = false;
    const sink = createPersistenceSink({ ...env, INGEST_DB_MAX_REQUESTS: String(writeBudget) }, entry, (msg, extra) =>
      logger.warn(msg, { instanceId, ...extra }),
    );
    // Persistence happens INSIDE the slice step. On a resumed instance the loop
    // replays and every step.do returns its cached result, so a slice reaches
    // Postgres at most once per successful step — no double write, no double count.
    const dbTotals: SliceDbCounters = {
      persisted: 0,
      inserted: 0,
      refreshed: 0,
      materiallyChanged: 0,
      rejected: 0,
      enqueued: 0,
      error: null,
    };
    let dbRequests = 0;

    /** Persist one slice's accepted items; merged into the step result. */
    async function persistSlice(
      items: ShadowJobResult[],
    ): Promise<{ receipts?: Receipt[]; dbRequests?: number; db?: SliceDbCounters }> {
      // Keep collecting R2 evidence, but never issue more data writes after an
      // ambiguous outcome. The final audit is still attempted separately.
      if (!sink.enabled || items.length === 0) return {};
      const receipts = initialReceipts(items);
      if (dbTotals.error !== null) return { receipts };
      // The client enforces the configured ceiling and returns zero new counts
      // when exhausted. Never add accumulated totals back into themselves.
      sink.restoreRequests(dbRequests);
      const r = await sink.persist(items, receipts);
      return {
        receipts, dbRequests: r.requests,
        db: {
          duplicates: r.dedupedInBatch,
          persisted: r.persisted,
          inserted: r.inserted,
          refreshed: r.refreshed,
          materiallyChanged: r.materiallyChanged,
          rejected: r.rejected,
          enqueued: r.enqueued,
          error: r.error,
        },
      };
    }

    // Counters are summed from step RESULTS below (never inside the step), because a
    // replay re-runs this loop and must arrive at identical totals.
    while (true) {
      assertSliceBudget(budget, limits);
      budget.slices++;
      sliceCount++;

      const sliceStepName = `scan-slice-${sliceCount}`;
      const sliceStepStart = Date.now();

      const sliceResult: ShadowSliceResult & { receipts?: Receipt[]; excluded?: {offset:number;reason:string}[] } = await step.do(
        sliceStepName,
        retry,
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
              // Item files must be stored as [item] arrays with exactly one
              // record. Reject plain objects, empty arrays, and multi-record
              // arrays — never silently discard extra records.
              const rawItem = extractPreSplitItem(parsed);

              // Pre-converted mode: the item already contains a NormalizedJob with
              // content_hash and slug computed locally. Validate the record
              // (fields exist with correct types, hash and slug match) before
              // accepting it. Invalid records throw — the workflow fails
              // rather than silently producing a partial result.
              // Skip the adapter mapping (htmlToMarkdown is too expensive
              // for 62KB items within 10ms CPU).
              // PreSplit mode: EVERY item must be a validated pre-converted
              // record. There is NO fallback to adapter mapping. If a record
              // does not have the expected { job, content_hash, slug } shape,
              // or if validation fails, the workflow throws and fails. This
              // prevents silently producing partial results from corrupt data.
              const validation = validatePreConvertedRecord(rawItem);
              items.push({
                job: validation.job,
                content_hash: validation.content_hash,
                slug: validation.slug,
              });
              // Count itemBytes only for accepted items
              const acceptedItem = items[items.length - 1];
              if (acceptedItem) {
                itemBytes += acceptedItem.job.description_md.length;
              }
            }

            // Enforce maxRecordsPerSource BEFORE the write: an over-cap batch is
            // truncated rather than partially persisted, so the cap is exact.
            const capped = truncateToRecordCap(items, limits.maxRecordsPerSource, acceptedRecords);
            const writeItems = capped.kept;
            const writtenBytes = writeItems.reduce(
              (sum, it) => sum + it.job.description_md.length,
              0,
            );

            // Write slice results to R2.
            let sliceWrites = 0;
            if (writeItems.length > 0) {
              const sliceKey = `${SHADOW_PREFIX}/${entry.source}/${preSplitId}/slice-${sliceCount}.json`;
              cfSubrequestsPhysical++;
              await env.NEXA_OBJECTS!.put(sliceKey, JSON.stringify(writeItems), {
                httpMetadata: { contentType: "application/json" },
              });
              sliceWrites = 1;
            }

            const moreToRead = sliceCount * batchSize < fetchResult.preSplitItemCount;
            const done = capped.reachedCap || !moreToRead;
            // CF subrequests = item reads + slice write (counted after step success).
            return {
              nextCursor: sliceCount + 1,
              done,
              scannedBytes,
              itemCount: writeItems.length,
              itemBytes: writtenBytes,
              cfSubrequests: (endItem - startItem + 1) + sliceWrites,
              capReached: capped.reachedCap && (capped.truncated || moreToRead),
              ...(await persistSlice(writeItems)),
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

          const excluded:{offset:number;reason:string}[]=[];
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
              acceptedRecords + items.length >= limits.maxRecordsPerSource ||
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
              let raw:unknown;
              try { raw=JSON.parse(rawText); } catch {
                excluded.push({offset:span.start,reason:'malformed_json'});cpuUsed+=itemCpu;continue;
              }
              job = mapRawItem(entry.source, raw, mapperCtx);
            } else {
              job = mapRawItem(entry.source, rawText, mapperCtx);
            }

            if (job) {
              const hashes = computeJobHashes(job);
              items.push({ job, content_hash: hashes.content_hash, slug: hashes.slug });
              itemBytes += job.description_md.length;
              cpuUsed += itemCpu;
            } else {
              excluded.push({offset:span.start,reason:'adapter_filtered'});
              // Item was filtered by the adapter (e.g. description < 60 chars).
              // Still count the CPU so the budget reflects actual work.
              cpuUsed += itemCpu;
            }
          }

          // If we processed all items in the window but the scanner says done,
          // the done flag is already set. If we stopped early, done is false.
          // If the scanner returned 0 items and next == cursor (window too small
          // for any item), never skip a byte into the middle of an input.
          if (!done && nextCursor <= cursor) {
            throw new Error('Feed scan stalled: use a larger window or pre-split this source');
          }

          // Enforce maxRecordsPerSource BEFORE the write. Reaching the cap ends
          // the run; the remaining feed items are deliberately not ingested.
          const capped = truncateToRecordCap(items, limits.maxRecordsPerSource, acceptedRecords);
          const writeItems = capped.kept;
          const writtenBytes = writeItems.reduce(
            (sum, it) => sum + it.job.description_md.length,
            0,
          );
          const capDone = capped.reachedCap;

          // Write slice results to R2.
          let sliceWrites = 0;
          if (writeItems.length > 0) {
            const sliceKey = `${SHADOW_PREFIX}/${entry.source}/${instanceId}/slice-${sliceCount}.json`;
            cfSubrequestsPhysical++;
            await env.NEXA_OBJECTS!.put(sliceKey, JSON.stringify(writeItems), {
              httpMetadata: { contentType: "application/json" },
            });
            sliceWrites = 1;
          }

          // CF subrequests = 1 raw window read + slice write (counted after step success).
          return {
            nextCursor, excluded,
            done: done || capDone,
            scannedBytes: scanResult.scannedBytes,
            itemCount: writeItems.length,
            itemBytes: writtenBytes,
            cfSubrequests: 1 + sliceWrites,
            capReached: capped.reachedCap && (capped.truncated || !done),
            ...(await persistSlice(writeItems)),
          };
        },
      );
      const receipts = sliceResult.receipts;
      if (receipts?.length || sliceResult.excluded?.length) {
        // A failed receipt write retries separately, never reissuing database mutations.
        await step.do(`receipts-${sliceCount}`,retry,async()=>{
          const key = `${SHADOW_PREFIX}/${entry.source}/${instanceId}/receipts-${sliceCount}.json`;
          const body = JSON.stringify({ instanceId, source: entry.source, slice: sliceCount, receipts: receipts ?? [], excluded: sliceResult.excluded ?? [] });
          await verifyReceiptObject(env.NEXA_OBJECTS!, key, body, () => { cfSubrequestsPhysical++; });
          return true;
        });
        receiptSteps++;
        cfSubrequestsTotal += 2;
        maxCfSubrequestsPerStep = Math.max(maxCfSubrequestsPerStep, 2);
      }
      cfSubrequestsTotal += sliceResult.cfSubrequests;
      maxCfSubrequestsPerStep = Math.max(maxCfSubrequestsPerStep, sliceResult.cfSubrequests);
      stepTimings.push({ name: sliceStepName, wallMs: Date.now() - sliceStepStart });

      totalItems += sliceResult.itemCount;
      acceptedRecords += sliceResult.itemCount;
      if (sliceResult.capReached) truncatedByRecordCap = true;
      if (sliceResult.db) {
        dbTotals.duplicates = (dbTotals.duplicates ?? 0) + (sliceResult.db.duplicates ?? 0);
        dbTotals.persisted += sliceResult.db.persisted;
        dbTotals.inserted += sliceResult.db.inserted;
        dbTotals.refreshed += sliceResult.db.refreshed;
        dbTotals.materiallyChanged += sliceResult.db.materiallyChanged;
        dbTotals.rejected += sliceResult.db.rejected;
        dbTotals.enqueued += sliceResult.db.enqueued;
        if (sliceResult.db.error && dbTotals.error === null) dbTotals.error = sliceResult.db.error;
      }
      if (sliceResult.dbRequests) dbRequests = sliceResult.dbRequests;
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
      // Normal slice: two lookups, job write, ID lookup, queue and material
      // change. Stop before starting another slice without headroom. The
      // REST client independently enforces the ceiling on conflict retries.
      if (sink.enabled && !preSplit && !dbTotals.error && dbRequests + 8 > writeBudget) {
        pausedForRequestBudget = true;
        break;
      }
    }

    // ── Final step: write-summary ──────────────────────────────
    // The summary write itself is 1 R2 put. Include it in the total so the
    // persisted summary contains the final correct count.
    const reconciliation = sink.enabled ? reconcile(totalItems, dbTotals) : undefined;
    if (reconciliation?.requiresReconciliation && dbTotals.error === null) {
      dbTotals.error = `Persistence requires reconciliation: ${reconciliation.status}, unknown=${reconciliation.unaccounted}`;
    }
    const summaryCfSubrequests = cfSubrequestsTotal + 1;
    const summary: ShadowIngestResult = {
      source: entry.source,
      feedUrl: entry.feedUrl,
      feedKind: entry.feedKind,
      instanceId,
      totalItems,
      recordsCap: limits.maxRecordsPerSource,
      truncatedByRecordCap,
      pausedForRequestBudget,
      ...(!preSplit && (truncatedByRecordCap || pausedForRequestBudget) && cursor<fetchResult.byteLength && fetchResult.fetchedAt ? {
        continuation:{cursor,bytes:fetchResult.byteLength,fetchedAt:fetchResult.fetchedAt},
      }:{}),
      totalScannedBytes,
      sliceCount,
      totalSteps: sliceCount + receiptSteps + 2, // fetch + slices + summary
      externalSubrequests: budget.externalSubrequests,
      cfSubrequests: summaryCfSubrequests,
      cfSubrequestsPhysical: cfSubrequestsPhysical + 1,
      maxCfSubrequestsPerStep,
      stepTimings,
      rawR2Key: fetchResult.rawR2Key,
      summaryR2Key: `${SHADOW_PREFIX}/${entry.source}/${instanceId}/summary.json`,
      durationMs: Date.now() - startMs,
      // Code provenance. Cloudflare Workflows do NOT pin an instance to the version
      // that created it: a resumed step runs whatever is deployed now. So the version
      // seen at the final step is compared with the version the run started on, and a
      // mismatch is recorded rather than silently corrupting the measurements.
      buildId: env.BUILD_ID ?? "unknown",
      startBuildId,
      codeChangedMidRun: (env.BUILD_ID ?? "unknown") !== startBuildId,
      supabase: {
        enabled: sink.enabled,
        reason: sink.reason,
        requests: dbRequests,
        ...dbTotals,
        ...(reconciliation ? { reconciliation } : {}),
        runRecorded: false,
      },
    };

    const summaryStepStart = Date.now();
    const audit = await step.do("write-summary", retry, async () => {
      let result = { runRecorded: false, requests: dbRequests, error: dbTotals.error };
      // Audit row inside the same durable step: it is retried with the summary and
      // replayed from cache, so a resumed instance cannot write a second row (the
      // deterministic pkey makes even a genuine re-write a no-op).
      // `ok` reflects the WHOLE run — R2 success with a failed DB write is not ok.
      if (sink.enabled && summary.supabase && reconciliation) {
        sink.restoreRequests(dbRequests);
        const rec = await sink.finish(
          {
            fetched: totalItems,
            // Contradictory counters are preserved in R2 for review. Do not
            // record overlapping outcomes as individually confirmed in SQL.
            ...(reconciliation.status === "inconsistent"
              ? { inserted: 0, updated: 0, rejected: 0, skipped: 0, unaccounted: totalItems }
              : { inserted: dbTotals.inserted, updated: reconciliation.updated,
                  rejected: dbTotals.rejected, skipped: reconciliation.skipped,
                  unaccounted: reconciliation.unaccounted }),
            truncated: 0,
            cap: limits.maxRecordsPerSource,
          },
          event.timestamp.toISOString(),
          dbTotals.error,
          instanceId,
        );
        result = {
          runRecorded: rec.recorded,
          requests: rec.requests,
          error: rec.recorded ? dbTotals.error : dbTotals.error ?? "ingest_runs audit write failed",
        };
      }
      // Save the actual audit outcome, not the pre-write placeholder. Return it
      // too: when the step is cached none of the callback's mutations replay.
      cfSubrequestsPhysical++;
      const supabase = summary.supabase && { ...summary.supabase, ...result };
      await env.NEXA_OBJECTS!.put(summary.summaryR2Key, JSON.stringify({ ...summary, supabase }), {
        httpMetadata: { contentType: "application/json" },
      });
      return result;
    });
    if (summary.supabase && audit) Object.assign(summary.supabase, audit);
    stepTimings.push({ name: "write-summary", wallMs: Date.now() - summaryStepStart });

    if (audit?.error) throw new Error("Persistence failed; inspect the private run summary");

    // ── Publish the new snapshot to the public cache ────────────────────────
    // Reached only when this source's ingest genuinely succeeded (a failed
    // persistence step throws above). The web Worker bumps its cache
    // generation, so visitors see the new data; entries from the previous
    // generation keep being served while they re-render one at a time, and a
    // failed run never reaches this point — that is what preserves the last
    // known-good snapshot.
    //
    // Best-effort by design: the data is already durable, so a publication
    // failure must not fail the run. It is logged and recorded in the summary.
    const cachePublication = await publishPublicCache(env, step, logger);
    summary.cachePublication = cachePublication;
    logger.info("public cache publication", { source: entry.source, ...cachePublication });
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

/**
 * Ask the web Worker to publish a new public-cache generation.
 *
 * Runs as a durable step so a retry cannot double-publish (the generation is a
 * monotonic counter, so even a replay is harmless). Returns a record instead of
 * throwing: ingestion success is what this workflow is accountable for.
 */
async function publishPublicCache(
  env: Env,
  step: WorkflowStep,
  logger: { info: (message: string, context?: LogContext) => void },
): Promise<{ published: boolean; generation?: number; status?: number; detail?: string }> {
  const origin = env.NEXA_WEB_ORIGIN;
  const token = env.CACHE_PUBLISH_TOKEN;
  if (!origin || !token) return { published: false, detail: "cache publication not configured" };
  try {
    return await step.do(
      "publish-public-cache",
      { retries: { limit: 2, delay: "15 seconds", backoff: "linear" }, timeout: "2 minutes" },
      async () => {
        const res = await fetch(`${origin}/api/cache/rebuild`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        });
        const body = (await res.json().catch(() => ({}))) as { generation?: number };
        return { published: res.ok, status: res.status, generation: body.generation };
      },
    );
  } catch (error) {
    logger.info("public cache publication failed", { detail: String(error) });
    return { published: false, detail: String(error) };
  }
}
