# Phase 2A — NEXA CV / File-Storage Separation: Read-Only Audit & Migration Plan

**Date:** 2026-12-14
**Audit basis:** default branch `arena/019f4801-freeborn` @ `4fef726` (PR #68 merged)
**Mode:** READ-ONLY. No code, storage, schema, Supabase, Vercel, DNS or data was modified.
**Evidence types:** source inspection (file:line) + live read-only SQL against the active Supabase project (`ydjnobnddcevbwytdvyw`, ACTIVE_HEALTHY) + read-only Cloudflare R2 checks.
**Status:** awaiting review. Nothing in the "Proposed implementation" sections has been executed.

---

## 1. Executive summary

| Question | Finding |
|---|---|
| How many CV storage call sites exist in the app? | **Exactly one bucket, one write, zero reads.** The entire Supabase Storage surface is a single `storage.from("cvs").upload()` in `app/api/profile/cv/route.ts:127`. |
| Is the bucket private? | **Yes.** Live: `cvs` → `public: false`, `allowed_mime_types = {application/pdf}`, `file_size_limit = 50 MiB` (5 MiB enforced in app code, not bucket). RLS enabled on `storage.objects`; 4 owner-scoped policies keyed on `auth.uid() = foldername[1]`. |
| Is there a download / preview / deletion flow? | **No.** No signed-URL code, no download route, no delete route, no `.storage` read anywhere in the repo. The stored PDF is **write-only** (write-only-dead): no UI or API ever reads `cv_storage_path`. |
| Orphaned objects? | **Yes — 34 of 52 objects (65%, 2,060 kB of 3,921 kB) are orphans** in production data. `cv_storage_path` is overwritten on every re-upload but the previous object is never deleted; uploads also occur **before** parsing, so parse failures leave objects with no DB reference. |
| Any dangling DB references / deleted-user objects? | 0 dangling paths; 0 objects belonging to deleted auth users; 1 user has objects but no saved path (all orphan). |
| Other DB tables holding file references? | **None.** Only `public.profiles.cv_storage_path` (text) and `public.profiles.raw_cv_text` (text, 15 rows, 75 kB) exist. |
| R2 staging target state? | `nexa-dev-objects` (private, WEUR) exists, **0 objects, 0 B** — empty and ready. |

**Bottom line:** The migration surface is *far* smaller than a typical file-heavy app: one write path, one column, one bucket, no read path. The main risks are not access-control — they are (a) the 34 existing orphans, (b) the write-before-validate ordering in the upload route, and (c) the fact that a future download feature must be built from scratch (which is convenient: we can design it R2-first, never Supabase-first).

---

## 2. Code-path inventory

### 2.1 Supabase Storage — actual call sites (exhaustive)

```
app/api/profile/cv/route.ts:127   supabase.storage.from("cvs").upload(storagePath, buffer, {contentType:"application/pdf", upsert:false})
```

Verified by: `grep -rnE "\.storage|createSignedUrl|getPublicUrl|signedUrl|/storage/v1/object" app lib components hooks scripts` → **1 hit** (the line above). No other bucket, no `.download()`, no `.remove()`, no `.list()`.

### 2.2 Upload flow (POST `/api/profile/cv`)

| # | Step | File:line | Notes |
|---|---|---|---|
| 1 | Supabase client (SSR, anon key + user cookie) | `app/api/profile/cv/route.ts:51` | `createClient()` from `lib/supabase/server.ts` |
| 2 | Auth: `supabase.auth.getUser()` → 401 if absent | `:55-60` | ✓ ownership gate |
| 3 | Rate limit 5/hour/user (`rateLimit("cv:"+userId, …)`) | `:63-66` | ⚠ in-memory, per-instance (not a global cap) — pre-existing |
| 4 | Requires `GEMINI_API_KEY` else 503 | `:69-71` | |
| 5 | Multipart parse; PDF only; 0 < size ≤ 4 MiB | `:77-95` | `MAX_BYTES = 4*1024*1024` |
| 6 | `markProfileStatus(userId, "parsing")` | `:99-100` | profile row write |
| 7 | `file.arrayBuffer()` → Buffer | `:103-122` | |
| 8 | **Storage upload (best-effort, non-fatal)**: path `${userId}/${Date.now()}-${safeName(fileName)}` | `:124-131` | **happens BEFORE extraction/validation** — any later throw = orphan |
| 9 | PDF text extraction (`extractPdfText`) | `:135-146` | throws → orphan |
| 10 | Gemini parse → validate → Cerebras review → consistency → ATS/metrics | `:150-300` | throws → orphan |
| 11 | `saveParsedProfile(...)` — profile + skills + experience + profile_versions | `lib/profile/queries.ts:95-260` | |
| 12 | `profiles.update({ cv_storage_path: cvPath })` — **fire-and-forget** (`.then(()=>{}, ()=>{})`) | `:354-356` | ⚠ failure silently ignored; re-upload overwrites, old object left behind |
| 13 | `profile_ai_metadata` upsert (service client) | `:360-420` | |
| 14 | 200 JSON | `:425+` | |

### 2.3 Download / preview / replacement / deletion flows

| Flow | Exists? | Evidence |
|---|---|---|
| **Download** original PDF | **No** | no route, no signed URL, no `.download(` anywhere |
| **Preview** original PDF | **No** | the "CV preview" (`components/cv-print-view.tsx`) renders the *parsed profile* and calls `window.print()`; it never touches storage |
| **Replacement** | Indirect only — `ReuploadCvButton` → `/onboarding?reupload=1` → new POST → `cv_storage_path` overwritten (`route.ts:355`). **Old object never deleted.** | `components/reupload-cv-button.tsx`, `app/onboarding/page.tsx:35-39` |
| **Deletion (user-initiated)** | **No delete flow.** "Delete account" opens a `mailto:` request (`components/delete-account-dialog.tsx:31`) — manual, not automated | |
| **CASCADE on account deletion** | `profiles.id → auth.users(id) on delete cascade` removes the DB row, **not** the storage object | `004_profiles_schema.sql:8` |
| **Cleanup job / cron** | None for CVs | `vercel.crons.disabled.json` is disabled |
| **Public sharing** | `app/p/[token]` renders `toSharedProfile()`: explicit 4-field allowlist (`full_name, country, headline, summary`) — `cv_storage_path` and `raw_cv_text` can never cross | `lib/profile/public.ts`, test `lib/server/__tests__/production-privacy.test.ts:29-40` |

### 2.4 UI components touching CV files

| Component | Role | Touches storage directly? |
|---|---|---|
| `components/cv-upload.tsx` | file picker, 4 MiB client check, POST `/api/profile/cv`, progress states | No — HTTP only |
| `components/reupload-cv-button.tsx` | confirm dialog → `/onboarding?reupload=1` | No |
| `components/cv-print-view.tsx` | prints parsed profile (not the PDF) | No |
| `components/shared-profile.tsx` | public view; allowlisted fields | No |
| `app/profile/cv/page.tsx`, `app/onboarding/page.tsx` | entry pages | No |

### 2.5 API routes in the repo (29) — only one is CV-file related

`find app/api -name route.ts` → 29 routes. Storage-relevant: `app/api/profile/cv/route.ts` only. `app/api/profile/route.ts` (PATCH) edits parsed profile fields; no storage access.

### 2.6 Bucket & policies (migration + live state)

- Migration: `supabase/migrations/20260526091842_005_storage_cvs.sql` (identical to `scripts/005_storage_cvs.sql`). **Only** migration touching `storage.objects`/`storage.buckets`; no later migration altered it.
- Live `storage.buckets`: `id=cvs, public=false, file_size_limit=52428800, allowed_mime_types={application/pdf}, created 2026-05-26`.
- Live `pg_class`: `storage.objects` **rls_enabled = true**; 4 policies, all `roles={public}` with predicate `bucket_id='cvs' AND auth.uid()::text = (storage.foldername(name))[1]`:

| Policy | CMD | Check |
|---|---|---|
| `cvs owner read` | SELECT | using pred |
| `cvs owner insert` | INSERT | with check pred |
| `cvs owner update` | UPDATE | using pred |
| `cvs owner delete` | DELETE | using pred |

- `storage.buckets` has RLS enabled, 0 policies (standard Supabase).
- Ownership model: first path segment **is** the owner's UUID (`{userId}/{timestamp}-{name}`). 52/52 objects: owner == folder == owner UUID, name matches `^[0-9a-f-]{36}/\d{13}-`, mimetype `application/pdf`.

### 2.7 Database references to files

Only two columns across all of `public` (`information_schema.columns`):

| Table.column | Type | Live state |
|---|---|---|
| `public.profiles.cv_storage_path` | text | 18 of 28 profiles set; points at `storage.objects.name` (44–75 chars); **never read by app code** — only `ProfileRecord` type (`lib/profile/types.ts:19`) and a privacy test |
| `public.profiles.raw_cv_text` | text | 15 rows, 75 kB total — the *extracted text*, not a file. Out of scope for Phase 2A (text column); must stay owner-only (already: profiles RLS owner read/update/insert) |

No other `%cv% / %file% / %storage% / %bucket%` column exists in `public`.

### 2.8 Auth & privacy controls in force

- Route server-side auth: `supabase.auth.getUser()` (cookie session) — 401 without it.
- Upload uses the **user-scoped client** (anon key + user JWT) — the insert policy additionally enforces `auth.uid() = folder`.
- No service-role usage for storage anywhere.
- Public share path uses an explicit allowlist (tested).
- RLS on `profiles`: owner read/update/insert (`004_profiles_schema.sql:88-103`, hardened in `20261212000000_hardening_anonymous_inserts.sql`); `production_privacy_boundary` migration closed public roles.

---

## 3. Live data snapshot (read-only, 2026-12-14)

Project `ydjnobnddcevbwytdvyw` (`supabase-red-flower`), storage service ACTIVE_HEALTHY.

| Metric | Value |
|---|---|
| Objects in `cvs` | **52** |
| Distinct owner folders | 19 |
| Total size | 3,921 kB |
| Referenced by `profiles.cv_storage_path` | **18** |
| **Orphan objects** (no referencing profile) | **34** (65%) — 2,060 kB |
| Superseded uploads (per-user duplicates) | 33 across 4 users; max **17** objects for one user |
| Profiles with a path | 18 / 28 |
| Dangling paths (DB → missing object) | 0 |
| Objects for deleted auth users | 0 |
| Users with objects but no saved path | 1 |
| Naming/owner/mime invariants | 52/52 OK (uuid folder, owner==folder, `application/pdf`, eTag present, ms timestamp prefix) |
| Upload window | 2026-05-26 → 2026-09-03 |
| `raw_cv_text` | 15 rows, 75 kB (3 profiles have a path but no text) |

### Why 34 orphans exist (root cause, from code)

1. Upload (`:127`) runs **before** text extraction/parse/validation (`:135-300`). Any failure throws → `markProfileStatus("failed")` → object stays, no DB reference (the `cv_storage_path` update at `:355` is never reached).
2. Re-upload writes a *new* timestamped key and overwrites `cv_storage_path` — the previous object is never deleted (`upsert:false`, no `.remove()`).
3. The `cv_storage_path` update itself is fire-and-forget (`.then(()=>{},()=>{})`) — a silent failure leaves the object unreferenced even on the happy path.
4. No deletion flow exists (account deletion is a manual mailto).

---

## 4. Security findings (ranked)

| # | Severity | Finding | Evidence | Recommendation |
|---|---|---|---|---|
| S1 | **Medium** | 34 orphaned CV PDFs (65%) persist with no owner-visible reference and no deletion path. GDPR-style "storage limitation" concern; PII at rest with no lifecycle. | live query §3 | Phase 2B: reconcile + lifecycle policy (keep current per user, delete superseded after grace; see §6) |
| S2 | **Medium** | Upload-before-validate: a mis-parse leaves a stored PDF. | `route.ts:124-131` then `:135-300` | Phase 2B: write to a staged key, promote only on success (or delete on failure); R2-native |
| S3 | Low | `cv_storage_path` update is fire-and-forget — silent failure → orphan. | `route.ts:355` | Await + log; or derive from deterministic key |
| S4 | Low | Rate limiter is in-memory, per-instance (not distributed) — pre-existing, unrelated to storage | `lib/rate-limit.ts` | Out of scope; note only |
| S5 | Info | Bucket `file_size_limit` 50 MiB vs app 4 MiB — app enforces tighter | live bucket row | Keep app limit; optionally tighten bucket |
| S6 | Info | Deleting an auth user cascades the `profiles` row but **not** storage objects | `004:8`, no delete route | R2 lifecycle + explicit delete in account-deletion runbook |
| S7 | Info | `profiles.cv_storage_path` / `raw_cv_text` are never sent to public sharing (allowlist) | `lib/profile/public.ts`, privacy test | Preserve this boundary in R2 mapping (metadata stays owner-only) |

No access-control defect found: bucket private, RLS enforced, owner-scoped, anon-key client, no service-role storage use, no public URL generation anywhere.

---

## 5. Proposed architecture (Phase 2B — for review, NOT implemented)

### 5.1 Target model

| Layer | Today | After |
|---|---|---|
| Bytes | Supabase Storage `cvs` (private) | **Cloudflare R2 private bucket** (dev: `nexa-dev-objects`; staging/prod: separate buckets, never public) |
| Reference | `profiles.cv_storage_path` (pure object path) | `profiles.cv_storage_path` stays, **plus** provenance: `cv_storage_backend` (`'supabase' \| 'r2'`), `cv_sha256`, `cv_size`, `cv_migrated_at` |
| Object key | `{uid}/{ts}-{name}.pdf` | `cvs/{uid}/{cv_id}.pdf` (opaque id, no name/timestamp leakage; keep `name` in metadata) — or a byte-identical copy of the old key for zero-friction migration. **Recommendation: key = old `cv_storage_path` string**, so migration is a straight copy and rollback is trivial. |
| Access | none today | **New authenticated download route** (`GET /api/profile/cv/[id]` → streams from R2 after `auth.getUser()` + owner check on key prefix) — server-side only, `Cache-Control: private, no-store`, `Content-Disposition: attachment`. Optional short-lived presigned URL is *not* required since there is no client-side direct access pattern today. |
| Readiness | — | Never public: no `r2.dev` public bucket URL, no custom domain; Worker binding or S3 API only. |

### 5.2 Access-control design (principles)

- **No public access:** bucket private; no R2 public URL; download only through the authenticated Next.js route; Worker-side endpoints (background engine) use `INTERNAL_API_TOKEN` fail-closed as already built.
- **Owner check at two layers:** route requires a valid Supabase session (`auth.getUser()`); server derives `uid` from session and **constructs/verifies the key prefix** — never trusts a client-supplied path (fix the path-traversal class preemptively; the current Supabase RLS does this in SQL, R2 has no RLS, so the check moves to app code — this is the principal security delta to get right).
- **No service-role in the user path:** app uses server-side R2 credentials scoped to this bucket; credentials in env vars only (Vercel project env additions need explicit approval — out of scope for this phase).
- **Audit:** log `reqId, uid, key, sha256, bytes, action` — no filename content.

### 5.3 Backward compatibility (existing Supabase files)

- Add `cv_storage_backend` (+ `cv_sha256`, `cv_size`) columns, default `'supabase'` while migration runs.
- **Dual-read:** download route resolves `backend='supabase'` → signed-URL stream from Supabase Storage (server-side `createSignedUrl`, never exposed publicly) or proxy; `backend='r2'` → R2 stream. New uploads go to **R2 only**.
- **Dual-write:** not needed — new uploads single-write to R2; Supabase bucket stays read-only for legacy.
- **Cutover flag:** env `CV_STORAGE_BACKEND=r2` (staging first); rollback = flip flag + keep legacy rows.
- **Freeze:** after Phase 2B ships, no new Supabase CV writes.

---

## 6. Migration plan (Phase 2B, staged; no real files migrate in 2A)

### Phase 2B-0 — Schema & config (no data movement)
- Migration: add `cv_storage_backend text not null default 'supabase' check in ('supabase','r2')`, `cv_sha256 text`, `cv_size bigint`, `cv_migrated_at timestamptz` to `profiles`. Reversible (`drop column`). RLS unchanged (owner-scoped).
- Add R2 bucket bindings/credentials for the Vercel app (separate from Worker; staging first). **No public bucket URL.**

### Phase 2B-1 — New code paths behind a flag (dark)
- Upload route: writes to R2 first after validation succeeds (remedies S2), computes `sha256` client-server, only then `saveParsedProfile` + sets `cv_storage_backend='r2'`, `cv_storage_path=key`, `cv_sha256`, `cv_size`. On failure: delete staged object (no orphan); if delete fails, record in a `cv_storage_gc` queue table / R2 lifecycle rule.
- Download route `GET /api/profile/cv` (auth → owner-only → stream) for both backends.
- Delete/replace: delete old object after successful new upload (or mark for GC).
- Tests: route unit tests for owner vs non-owner; path-traversal attempts; flag matrix.

### Phase 2B-2 — Reconcile existing data (script, dry-run first)
1. **Dry-run census script** (read-only): for every object in `cvs` → classify `referenced-current` / `superseded` (same owner, older) / `orphan-no-db` / `owner-missing`. Output JSON report + totals. *Expected now: 18 current, 34 orphans, 0 dangling.*
2. **Decision gate (needs product sign-off):**
   - Copy only the **18 current** files to R2 (`cvs/{same key}`), verify sha256 against Supabase object, set `backend='r2'`, `cv_sha256`, `cv_migrated_at`.
   - The **34 orphans**: recommended **delete after a 30-day grace** with a manifest of (key, size, sha256, owner, created_at) kept for audit — they are unreferenced duplicates/parse-failures. *Alternative:* copy all 52 (safer, more storage, larger GDPR surface). **This is the one judgment call for review.**
3. Idempotent copy: key-addressable; re-run = skip if sha256 matches. No duplicate uploads: one R2 key per Supabase key.
4. Integrity: per-object sha256 + size compare (source vs R2); manifest file with totals; any mismatch → leave `backend='supabase'`, report.
5. Recovery: job is resumable per key; failures retried; nothing deleted until its R2 copy is verified.

### Phase 2B-3 — Cutover & verification
- Staging: full dry-run → copy → verify → flip `CV_STORAGE_BACKEND=r2` on staging; live E2E: upload→download→re-upload (old deleted)→delete; confirm Supabase bucket untouched.
- Production: same runbook, off-peak; keep Supabase bucket read-only for N days.

### Rollback
- **Instant (flag):** `CV_STORAGE_BACKEND=supabase` → app reads legacy backend again (Supabase objects are never deleted during 2B; only after a long grace when adoption is confirmed).
- **Per-object:** rows with `backend='r2'` keep `cv_sha256`; re-point a row back to its original Supabase key while the bucket is retained.
- **Schema:** columns are additive; drop after stability.
- **Data:** RC1 deletes nothing from Supabase during 2B (orphan cleanup is a separate, signed-off step).

### GC / no-orphans policy (new, ongoing)
- Upload: stage → validate → promote → commit DB; any failure path deletes the staged key; unmatched R2 objects older than 24 h are swept by an R2 lifecycle rule (`Prefix cvs/`, delete after N days **not referenced** — implement as Worker cron in a later phase, or simply "lifecycle deletes unfinalised staging prefix `cvs-staging/`").
- Replace/delete actions remove the previous object immediately (or mark for sweep).

### Supabase write budget
No new writes during 2A. In 2B: one `UPDATE` per migrated row (18 rows) + columns only; upload path unchanged in write count (same profile writes as today, just one extra row update is already done today). No polling, no per-request DB writes.

---

## 7. Testing plan (Phase 2B; nothing runs in 2A)

| Area | Test |
|---|---|
| Access control | unauthenticated → 401; other user's key → 404/403; own key → 200 stream; traversal (`../`, url-encoded, absolute) rejected |
| Privacy | response headers `Cache-Control: private, no-store`; no public URL surfaces in HTML/JSON; share page still allowlist-only (existing test) |
| Integrity | sha256(source)==sha256(R2) per object; size; re-run idempotent; manifest sums match |
| Backward compat | legacy row (`backend='supabase'`) downloads via legacy path; new row via R2; flag flip both ways |
| Orphans | failed parse leaves 0 new objects; replace deletes old; sweep deletes only staging prefix |
| Rate limits | upload 5/h still enforced; download rate-limited |
| Rollback drill | flip flag under load; verify no broken downloads |
| E2E (staging) | upload → profile saved → download bytes equal uploaded → re-upload → old gone → delete → 404 |

---

## 8. Open questions for review (decisions needed before 2B)

1. **Orphans (34):** delete-after-grace (recommended) vs copy-all-52? Needs explicit sign-off — it is deletion of user PII.
2. **Key scheme:** keep the existing `{uid}/{ts}-{name}` strings as R2 keys (simple, leaky filename) vs opaque ids (privacy, more mapping code). Recommendation: keep keys to make rollback trivial; sanitise on new uploads only.
3. **Download UX:** there is no download feature today at all — should 2B add one (implied by "preserve secure downloads"), or only migrate storage and keep no-download parity? (Recommendation: add owner-only download route as part of 2B.)
4. **`raw_cv_text`:** stays in Supabase (not a file). Confirm out of scope for 2B.
5. **Credentials path:** app-side R2 access needs new env vars in Vercel — requires approval and separate change (not touched in 2A).

---

## 9. Boundaries honoured in this phase

- No files modified in the repo except this report (`docs/phase2a-cv-storage-audit.md`).
- Supabase: SELECT-only queries; no writes, no migrations, no bucket/policy changes; no file downloads.
- Cloudflare: read-only bucket info; no deploys (staging Worker untouched since verification).
- Vercel/Supabase config, DNS, auth, production data: untouched. No scraping/AI work started.
