# NEXA Phase 2B — B0 Completion Report

**Date:** 2026-12-14
**Branch:** `feat/phase2b-b0-b1-ingest-shadow` (off `4fef726`)
**Scope:** B0 — vendor port of pure ingestion modules into `nexa-background-engine` + parity tests + bounded slices/budgets

---

## Verification Status

| Check | Result |
|---|---|
| **Typecheck** (production + test) | ✅ Both `tsc --noEmit` pass |
| **Unit tests** | ✅ 41/41 pass (10 files) |
| **Builds** (staging / dev / production) | ✅ All 3 dry-run builds OK |
| **E2E** (local Workflows + R2) | ✅ 19/19 pass |

> **E2E note:** An initial run showed 3 failures in `test-object-lifecycle` workflow status output fields (`read`, `deleted`, `size` returned `None`). **Baseline verified**: a clean checkout at commit `4fef726` (same `verify-local-workflows.sh` script) passed 19/19. Re-running on the B0 branch also passed 19/19. The initial failure was a **flaky polling race** — the Workflows status endpoint returned partial output during a polling window; the workflow itself completed correctly (3 steps, all operations true, R2 cleaned up). No regression.

---

## New Modules — `nexa-background-engine/src/ingest/`

| Module | Lines | Purpose |
|---|---|---|
| `sha256.ts` | 127 | Pure synchronous SHA-256. Byte-identical to `node:crypto`, no `nodejs_compat` flag needed. |
| `feed-scan.ts` | 373 | Bounded byte-range scanners for JSON arrays + RSS items. String-aware, resume-safe. |
| `adapters.ts` | 326 | 5 pure per-item mappers: remotive, remoteok, himalayas, weworkremotely, greenhouse. |
| `html-fast.ts` | 173 | Fast HTML→Markdown. Parity-proven: 2,562 items / 0 mismatches vs app. |
| `limits.ts` | 176 | Slice/budget limits, CPU cost model, assertion guards. |

## Ported Modules (patched to use pure SHA-256)

| Module | Lines | Notes |
|---|---|---|
| `normalize.ts` | 618 | `createHash('sha256')` → `sha256Hex()` from `./sha256`. No `node:crypto` imports remain. |
| `source-id.ts` | 9 | `createHash` → `sha256Hex`. `stableSourceId(source, url)` → `${source}:${sha256Hex(url).slice(0,32)}` |
| `intelligence.ts` | 477 | Ported verbatim from app `lib/intelligence.ts` |
| `locationPolicy.ts` | 120 | Ported verbatim from app `lib/locationPolicy.ts` |
| `eligibility-evidence.ts` | 36 | Ported verbatim from app |
| `validate.ts` | 159 | Ported verbatim from app |
| `slug.ts` | 13 | Ported verbatim from app |
| `types.ts` | 14 | Shared types |
| `he.d.ts` | 8 | Ambient type for `he` package |

**Total ingest module lines:** 2,629

---

## Test Suite — `nexa-background-engine/test/unit/`

### `ingest-sha256.test.ts` (6 tests)
Differential parity of pure SHA-256 vs `node:crypto`:
- NIST FIPS 180-4 test vectors
- Block-size boundaries (55/56/63/64/65/119/120/127/128/129 bytes)
- Unicode / multi-byte content
- 200 random binary byte arrays
- 100KB long input
- Determinism across repeated calls

### `ingest-scanner.test.ts` (7 tests)
Feed scanner correctness:
- `locateJsonArrayStart`: finds `"jobs"` key and top-level arrays
- String-aware brace/bracket scan on adversarial nested JSON
- Exact item counts on all 6 JSON fixtures (12/20/28/733/551/101)
- All spans parse as valid JSON
- Resume-safety: 64KB windows vs 1MB default (remotive.json)
- RSS: exact byte spans vs reference regex on all 5 WWR feeds
- RSS: case-insensitive item tags
- RSS: resume-safety across 32KB windows

### `ingest-parity.test.ts` (7 tests)
**Differential adapter parity** — the core B0 acceptance criterion:
- Stubs `fetch` to serve fixture payloads for each feed URL
- Runs the **app's real adapter functions** (`fetchRemotive`, `fetchRemoteOK`, `fetchHimalayas`, `fetchWeWorkRemotely`, `fetchGreenhouse`) as the reference implementation
- Runs the **worker's mappers** (`mapRemotiveJob`, `mapRemoteOkJob`, `mapHimalayasJob`, `parseWwrItem`, `mapGreenhouseJob`) on the same raw items
- Compares field-by-field for every `NormalizedJob`

**Coverage:**
- Remotive: 12/12 items → 12 NormalizedJobs
- RemoteOK: 100/100 items → 100 NormalizedJobs
- Himalayas: 100/100 items → 100 NormalizedJobs
- WeWorkRemotely: 1,116/1,116 items → 1,116 NormalizedJobs
- Greenhouse: 1,285/1,312 items → 1,285 NormalizedJobs (27 filtered by `detectRemote`)
- **Total: 2,640 raw items, 2,613 NormalizedJobs, field-by-field parity, 0 mismatches**

Plus content_hash and source_id parity checks across all sources.

---

## Key Technical Decisions

### 1. Pure SHA-256 instead of `nodejs_compat`
Web Crypto's `subtle.digest` is async — it can't drop into synchronous hash functions without changing every call site. A pure TypeScript SHA-256 is:
- Byte-identical to `createHash('sha256')` (verified on 200+ test vectors)
- No runtime flags needed (no `compatibility_flags: ["nodejs_compat"]`)
- No bundle risk (no Node built-ins)
- ~157ms for 1,000 × 20KB hashes (acceptable, called once per job)

### 2. Byte-level scanner instead of whole-blob `JSON.parse`
The largest feed (Greenhouse cloudflare: 9.9MB) cannot be `JSON.parse`d in one Workflows step on the Workers Free plan (measured: 39ms CPU vs 10ms per-step limit). Instead:
- Raw payload stored once in R2
- Each slice step reads a bounded byte range (≤256KB window)
- Scanner walks item boundaries in place (string-aware for JSON, case-insensitive for RSS)
- `JSON.parse` runs on exact item bytes only — identical to parsing the whole payload and indexing `data.jobs[i]`

Measured scan speeds: JSON ~301 MB/s, RSS ~723 MB/s.

### 3. Differential parity via fetch stub + require-shim
The app's adapters call global `fetch` and `require('he')`. To run true differential parity in the worker's vitest:
- **Fetch stub**: maps feed URLs to fixture files, so the app's real adapters run against the exact same payloads the worker scanner consumes
- **`appRequireShim` vitest plugin**: anchors the app module's `require('he')` / `require('node-html-parser')` to the worker's own dependency copies (same pinned versions: `he@1.2.0`, `node-html-parser@9.0.0`, `entities@8.0.0`). Without this, in worker-only CI (no root `node_modules`), the app module silently falls back to degraded regex text extraction — a different code path than production.

### 4. Dual tsconfig
- **`tsconfig.json`**: production typecheck — `src/**` only, `@cloudflare/workers-types` only. Keeps the production bundle strict and worker-only.
- **`tsconfig.test.json`**: extends production, adds `@types/node`, `@/*` → `../*` path mapping. Allows the differential test to import app source and use Node APIs (`node:fs`, `node:crypto`) without polluting the production typecheck.
- `package.json` `typecheck` script runs both: `tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json`

### 5. `RequestInit` cache augmentation
The app source calls `fetch(url, { cache: 'no-store' })`. Workers types' `RequestInit<Cf = CfProperties>` deliberately omits `cache`. Added a generic interface augmentation inside `declare global` in `src/env.d.ts` (must match the type-parameter name `Cf = CfProperties` to merge correctly).

---

## Feeds / Fixtures Used (`/tmp/feeds/`)

| Feed | Size | Items |
|---|---|---|
| `remotive.json` | 242,748 B | 12 |
| `remoteok.json` | 810,470 B | 100 + legal notice |
| `himalayas_p0.json` | 133,639 B | 20 |
| `himalayas_p20.json` | 142,983 B | 20 |
| `himalayas_p40.json` | 173,619 B | 20 |
| `himalayas_p60.json` | 159,687 B | 20 |
| `himalayas_p80.json` | 111,637 B | 20 |
| `gh_cf_page1.json` | 9,926,543 B | 551 |
| `gh_stripe.json` | 5,756,400 B | 733 |
| `gh_discord.json` | 284,409 B | 28 |
| `wwr_programming.rss` | 260,786 B | 25 |
| `wwr_design.rss` | 583,262 B | 55 |
| `wwr_product.rss` | 2,733,869 B | 236 |
| `wwr_customer-support.rss` | 2,100,306 B | 192 |
| `wwr_sales-and-marketing.rss` | 6,110,810 B | 608 |

**Total: 11 feeds, 2,640 raw items (2,613 after adapter filtering), 29.5 MB raw (4.97 MB gzipped)**

---

## Files Changed / Created

### New files
```
nexa-background-engine/src/ingest/sha256.ts          (127 lines)
nexa-background-engine/src/ingest/feed-scan.ts       (373 lines)
nexa-background-engine/src/ingest/adapters.ts        (326 lines)
nexa-background-engine/src/ingest/html-fast.ts       (173 lines)
nexa-background-engine/src/ingest/limits.ts          (176 lines)
nexa-background-engine/test/unit/ingest-sha256.test.ts    (66 lines)
nexa-background-engine/test/unit/ingest-scanner.test.ts  (170 lines)
nexa-background-engine/test/unit/ingest-parity.test.ts   (276 lines)
nexa-background-engine/tsconfig.test.json
```

### Modified files
```
nexa-background-engine/package.json          (typecheck script: dual tsconfig)
nexa-background-engine/tsconfig.json         (exclude test files from production typecheck)
nexa-background-engine/src/env.d.ts          (added RequestInit cache augmentation)
nexa-background-engine/src/ingest/normalize.ts    (createHash → sha256Hex)
nexa-background-engine/src/ingest/source-id.ts    (createHash → sha256Hex)
nexa-background-engine/vitest.config.ts    (appRequireShim plugin, @ alias)
```

### Deleted
```
nexa-background-engine/test/unit/zz-alias-probe.test.ts  (temp probe, replaced by real parity tests)
```

---

## B1 (Not Started)

B1: authenticated manual-only shadow source workflow starting `remotive:api`, parity vs Node, expand to ≥5 representative sources incl. largest WWR + Greenhouse feeds; isolated branch + PR; stop after B1.

**Plan:**
1. Create shadow workflow (`src/workflows/shadow-ingest.ts`) that: fetches a feed URL → stores raw payload in R2 → scans in bounded slices (using `feed-scan.ts` + `limits.ts`) → maps items through `adapters.ts` → computes content_hash/source_id/slug → writes results to R2 (shadow only, no Supabase writes).
2. Internal trigger endpoint (`POST /internal/v1/trigger/shadow-ingest`) with auth + idempotency key.
3. Manual-only: no cron, no automatic scheduling.
4. Start with `remotive:api` (smallest: 242KB, 12 items), verify parity, expand to ≥5 sources.
5. Parity report: compare worker output vs app adapter output (content_hash, source_id, slug, all fields).
6. Deploy to staging, run real shadow runs, measure CPU/subrequests/parity.
7. PR + report. STOP after B1.
