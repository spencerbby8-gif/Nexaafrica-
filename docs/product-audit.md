# NEXA · product baseline and verification matrix

Read-only review of PR 73 at `3465ed1b2a`. **I** implemented with at least the stated preview observation; **P** partial; **B** broken behavior in baseline; **M** missing from inspected surfaces; **U** unverified. An anonymous sign-in redirect is not an authenticated test. Route families are listed once, not per record. API handlers were inventoried from source, not executed as mutation probes.

## Priority matrix (baseline)

|Surface|Status|Finding / priority|
|---|---|---|
|Home|P|15 roles on staging but no cards when intelligence is empty. Queue counts displace applicant actions. P0: separate screened and verified results.|
|Search|P|Form advertises skills but query matches title/company. Results count describes first batch. P0.|
|Filters|B|Intelligence link rebuilds URL without USD, employment type or remote flags. Remote and Africa flags redundant under public policy. Freshness supported in API, absent in UI. P0.|
|Company discovery|P|12 indexed in sample; missing main navigation, directory search and provenance context. Aggregated by name slug, not legal entity. P1.|
|Private research|U|Existing requireAdmin and staging RPC; no reviewer session. Preserve veto and suppressed drafts. P0 boundary.|
|Account save, CV, share, preferences|U|Session or valid private token required. No outbound email or login attempt.|
|Application tracking, notes, deadlines, saved searches, recents|M|No dedicated UI identified. Explicit local-only tracking and repeat searches first; avoid silent history.|
|Country, compensation, seniority|P|Geography can be a long mixed list; USD filter does not prove pay. No reliable structured experience range established.|
|Alerts and notifications|M|No delivery flow established. No new scheduling or email.|
|Provider health, ingestion, audit, reservations|U|Gated admin surfaces and existing workflow records; not tested with credentials. No new operator writes.|
|Evidence, claim review, approval|P|Public index empty, separate private previews. No public sample or real reviewer session. Do not infer approval from retrieval.|
|Duplicate controls|U|Existing source IDs and cursor contract; cross-source duplicate accuracy not measured.|
|Navigation & accessibility|P|Mobile lacks direct companies/research. Multiple filter groups and intent links precede first listing. Keyboard and narrow layouts need targeted verification.|

## Routes before changes

|Path|Method / page|Status|Observed or source boundary|
|---|---|---|---|
|`/about`|Page|I|Rendered on both widths; see feature matrix|
|`/admin/acquisition`|Page|U|Sign-in redirect on both widths; private content untested|
|`/admin/ai`|Page|U|Sign-in redirect on both widths; private content untested|
|`/admin/ai-control`|Page|U|Sign-in redirect on both widths; private content untested|
|`/admin/observability`|Page|U|Sign-in redirect on both widths; private content untested|
|`/admin/refresh`|Page|U|Sign-in redirect on both widths; private content untested|
|`/admin/trust`|Page|U|Sign-in redirect on both widths; private content untested|
|`/api/agent-bridge`|GET, POST|U|Not invoked directly|
|`/api/ai/analytics`|GET|U|Not invoked directly|
|`/api/ai/benchmark`|GET, POST|U|Not invoked directly|
|`/api/ai/company-research/publish`|POST|U|Not invoked directly|
|`/api/ai/company-research`|GET, POST|U|Not invoked directly|
|`/api/ai/health`|GET|U|Not invoked directly|
|`/api/ai/pilot`|GET, POST|U|Not invoked directly|
|`/api/ai/probe`|GET, POST|U|Not invoked directly|
|`/api/ai/process`|GET, POST|U|Not invoked directly|
|`/api/ai/quality`|GET, POST|U|Not invoked directly|
|`/api/ai/registry`|GET|U|Not invoked directly|
|`/api/ai/reprocess`|GET, POST|U|Not invoked directly|
|`/api/ai/trace/[id]`|GET|U|Not invoked directly|
|`/api/ingest`|POST|U|Not invoked directly|
|`/api/ingest/run`|GET, POST|U|Not invoked directly|
|`/api/ingest/status`|GET|U|Not invoked directly|
|`/api/jobs/backfill-intelligence`|GET, POST|U|Not invoked directly|
|`/api/jobs/backfill-trust`|GET, POST|U|Not invoked directly|
|`/api/jobs/deactivate-stale`|GET, POST|U|Not invoked directly|
|`/api/jobs/report`|POST|U|Not invoked directly|
|`/api/jobs`|GET|U|Not invoked directly|
|`/api/models/discover`|GET, POST|U|Not invoked directly|
|`/api/og`|GET|U|Not invoked directly|
|`/api/pipeline/status`|GET|U|Not invoked directly|
|`/api/profile/cv`|GET, POST|U|Not invoked directly|
|`/api/profile`|PATCH|U|Not invoked directly|
|`/api/providers/audit`|GET|U|Not invoked directly|
|`/api/providers/status`|GET, POST|U|Not invoked directly|
|`/api/seo-status`|GET|U|Not invoked directly|
|`/api/test-second-opinion`|GET, POST|U|Not invoked directly|
|`/auth/callback`|GET|U|Not invoked directly|
|`/auth/sign-out`|GET, POST|U|Not invoked directly|
|`/companies/[slug]`|Page|I|Sample navigated in Chromium at both widths|
|`/companies`|Page|P|Rendered on both widths; see feature matrix|
|`/contact`|Page|I|Rendered on both widths; see feature matrix|
|`/guides/[slug]`|Page|I|Sample navigated in Chromium at both widths|
|`/guides`|Page|I|Rendered on both widths; see feature matrix|
|`/how-it-works`|Page|I|Rendered on both widths; see feature matrix|
|`/jobs/[category]/[country]`|Page|I|Sample navigated in Chromium at both widths|
|`/jobs`|Page|P|Rendered on both widths; see feature matrix|
|`/onboarding`|Page|U|Sign-in redirect on both widths; private content untested|
|`/p/[token]`|Page|U|No authorized shared profile token|
|`/`|Page|P|Rendered on both widths; see feature matrix|
|`/privacy`|Page|I|Rendered on both widths; see feature matrix|
|`/profile/cv`|Page|U|Sign-in redirect on both widths; private content untested|
|`/profile`|Page|U|Sign-in redirect on both widths; private content untested|
|`/remote-jobs/[country]`|Page|I|Sample navigated in Chromium at both widths|
|`/remote-jobs/search/[intent]`|Page|I|Sample navigated in Chromium at both widths|
|`/research/[id]`|Page|U|No published sample|
|`/research`|Page|P|Rendered on both widths; see feature matrix|
|`/robots.txt`|Handler|U|Not invoked directly|
|`/role/[slug]`|Page|I|Sample navigated in Chromium at both widths|
|`/saved`|Page|U|Sign-in redirect on both widths; private content untested|
|`/settings`|Page|U|Sign-in redirect on both widths; private content untested|
|`/sign-in`|Page|P|Rendered on both widths; see feature matrix|
|`/sitemaps/core`|GET|U|Not invoked directly|
|`/sitemaps/jobs/[chunk]`|GET|U|Not invoked directly|
|`/sitemaps.xml`|GET|U|Not invoked directly|
|`/terms`|Page|I|Rendered on both widths; see feature matrix|
|`/trust-and-safety`|Page|I|Rendered on both widths; see feature matrix|

## Upgrade delta · review boundaries

- New page `/workspace` (device-local, no indexing, no backend). Tracking is explicit. Notes are **not** account-private and persist after sign-out. Saved searches rerun an allowlisted query, never send email. No recent-view tracking, remote sync, reminders or notifications.
- The baseline customer-support hub showed 21 active roles and 0 visible. Use the same displayed rows rather than broader `countJobs`. Country hubs previously described a general Africa pool as hiring in one country. Literal country mentions now appear separately; never treat these as approvals. Name normalization, translation and multiple-country adjudication remain open.
- Job sorting is for loaded records only. Freshness, USD, category, type, text and intelligence use existing server filters. No new schema or AI operations. Home uses screened jobs only when verified selection is empty. No intelligence badge upgrade.
- Company pages use only recent **published** reports, exact name match is not identity resolution. Staging index was empty. No evidence or allegations are released by this change.
- Admin-only stale-first review, counts and keyboard-accessible navigation; same `requireAdmin`, staging RPC and V3 prose suppression. Not authenticated in walkthrough. No new approval, budget or execution controls.
- Follow-up: test authenticated bookmarks, private CV/profile, editorial review and operator controls with approved accounts; validate citations against an approved public record; improve structured salary periods and experience sources before adding filters. Confirm cross-source duplicates, slow-connection behavior and pagination with larger approved fixtures. Keep V3 on staging.
