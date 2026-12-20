# PR #78 production gate — corrected migration and deployment protocol

**MERGE HOLD remains. This document does not authorize production changes.**

## Evidence boundary

The production catalog was read only. Production `ydjnobnddcevbwytdvyw` had 52 migration versions, RLS disabled on four intelligence tables, broad anonymous/authenticated ACLs, and no security-invoker option on `job_intelligence_summary`. The 31-column `public.aggregate_company_intelligence()` definition had MD5 `187b5e38272d22e10342ab76346f6921`. `refresh_company_intelligence()` references it in its body; the catalog dependency query returned no dependent relations.

The production branch action `a91a731f54d245aab00505738a8746d1` stopped at `20260801000000_stabilization_admission_queue_learning.sql` with SQLSTATE 42P13. Its legacy `CREATE OR REPLACE` cannot replace the newer return row type. Four legacy migrations contain downgrade-capable definitions. Their guarded replacements now preserve a newer signature and body. Fresh chains still create the intended final function.

`production-baseline.json` pins the observed 52 versions. The replay additionally applies the ten older untracked schema migrations through `20260819100000`, reproducing the production function definition hash exactly. `production-drift.sql` restores the observed lost ACL/RLS state and numeric salary columns locally. The truth pilot and newest five migrations start absent. This is a focused production-like schema, not a full production data clone; unrelated backup tables and hosted infrastructure are outside the replay. PostgreSQL engine differences are recorded in the evidence artifact and are not hidden.

The runner extracts the preserved legacy aggregate statement, proves SQLSTATE 42P13, rolls it back, then applies all 16 pending migrations in individual transactions in timestamp order. It records every hash, checks the aggregate definition after every file, calls the aggregate and refresh function with controlled rows, and tests RLS, ACLs, view security, board ownership and revision conflicts, and manual-profile execution and ownership. The auth/profile grants in the local shim mirror the observed hosted ACLs; no hosted role is changed.

## Why the hosted workflow failed

Supabase's default branch `main` is linked to `arena/019f4801-freeborn`. Its action runs clone and pull successfully, then the migrate step dies. The deprecated branch summary `MIGRATIONS_FAILED` agrees with those action steps. The failure is migration drift, not Vercel, R2 or the applicant UI. The new GitHub Actions `production-replay` job proves the corrected clone/baseline/health/migrate path against the production-like schema. It does not claim that a hosted production run has completed.

All 16 migrations were replayed, including `20261219040000_truth_pilot.sql`. That file is additive private pilot schema: no cron, model call or public grant is enabled by the replay. Applying it to production still requires the same explicit production migration approval as the other files. No production AI activation is implied.

## Fresh staging AI gate

[PR78-STAGING-AI.md](PR78-STAGING-AI.md) records one fresh automatic provider call and its sealed recovery. This proves staging orchestration and persistence, not production AI readiness.

## Actual deployment triggers

Vercel project `v0-nexa-platform-architecture` has GitHub production branch `arena/019f4801-freeborn`; the current production deployment comes from that ref. Supabase action history also shows production workflow runs from that ref. A merge therefore initiates a production Vercel build and a Supabase production deployment attempt. There is no safe assumption that Supabase can be deferred until after merging.

## Required safe order after explicit approval

1. Keep the hold while refreshing the read-only production ledger, aggregate signature/hash, ACLs, pending file list and backup/PITR restore evidence. If any differ from the pinned baseline, rerun the replay before approval.
2. Review and approve all 16 forward migrations as one database release. Schedule a maintenance window and pause affected ingestion/intelligence writers. Do not enable production AI or deploy the staging clock.
3. From the reviewed PR SHA, perform the approved production migration deployment. Do not run it from an unreviewed branch or use migration repair to hide drift. Each successful file must have a ledger entry; any failure stops the release.
4. Independently verify the production aggregate signature and behavior, forced RLS on four tables, invoker view, anonymous/authenticated denials, service grants, applicant-board ownership, and authenticated-only manual-profile execution. Verify existing public job discovery and current production application behavior before merging new application code.
5. Only after those checks pass, approve the PR merge. Vercel builds the merged application. Supabase should find all 16 versions recorded and complete migrate as a no-op; verify the actual action run rather than assuming this.
6. Verify Vercel READY state and production aliases, sitemap/robots behavior, applicant onboarding, job discovery, employer handoff and private CV behavior. Keep Cloudflare ingestion and production AI as separate approval-gated releases.

## Rollback

- **During migrations:** stop immediately. The failing file rolls back; earlier committed files remain. Stop dependent writers and use a reviewed forward repair. Do not weaken RLS, drop new tables, reset queue state or rewrite migration history. Restore the approved backup only for demonstrated data/schema damage, with a separate recovery authorization.
- **After merge/application failure:** open a revert PR for the application merge commit; Vercel will deploy the reverted application through the normal Git path. Do not roll back compatible additive database schema or relax privacy controls as an application shortcut.
- **Supabase no-op migrate failure:** keep the application on the last verified deployment and investigate the actual action logs. Do not retry blindly or mark versions applied without object-level proof.
- **Worker issue:** production Workers were never cut over by this PR merge. Keep them on their prior verified versions and resolve separately.

## Gates that cannot be proven locally

Actual production migration execution, hosted production action completion, production Vercel promotion, production role behavior with real Supabase JWTs, and a production backup restore remain unexecuted until separately approved. Local and staging evidence narrows risk but cannot prove those gates. The MERGE HOLD must remain until every required gate has actual evidence.
