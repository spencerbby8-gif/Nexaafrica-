# PR #78 production gate — corrected migration and deployment protocol

**MERGE HOLD remains. This document does not authorize production changes.**

## Evidence boundary

The production catalog was read only. Production `ydjnobnddcevbwytdvyw` had 52 migration versions, RLS disabled on four intelligence tables, broad anonymous/authenticated ACLs, and no security-invoker option on `job_intelligence_summary`. The 31-column `public.aggregate_company_intelligence()` definition had MD5 `187b5e38272d22e10342ab76346f6921`. `refresh_company_intelligence()` references it in its body; the catalog dependency query returned no dependent relations.

The production branch action `a91a731f54d245aab00505738a8746d1` stopped at `20260801000000_stabilization_admission_queue_learning.sql` with SQLSTATE 42P13. Its legacy `CREATE OR REPLACE` cannot replace the newer return row type. Four legacy migrations contain downgrade-capable definitions. Their guarded replacements now preserve a newer signature and body. Fresh chains still create the intended final function.

`production-baseline.json` pins the observed 52 versions. The replay additionally applies the ten older untracked schema migrations through `20260819100000`, reproducing the production function definition hash exactly. `production-drift.sql` restores the observed lost ACL/RLS state and numeric salary columns locally. The truth pilot and newest five migrations start absent. This is a focused production-like schema, not a full production data clone; unrelated backup tables and hosted infrastructure are outside the replay. PostgreSQL engine differences are recorded in the evidence artifact and are not hidden.

The runner extracts the preserved legacy aggregate statement, proves SQLSTATE 42P13, rolls it back, then applies all 15 non-pilot pending migrations in individual transactions in timestamp order. It records every hash, checks the aggregate definition after every file, calls the aggregate and refresh function with controlled rows, and tests RLS, ACLs, view security, board ownership and revision conflicts, and manual-profile execution and ownership. The auth/profile grants in the local shim mirror the observed hosted ACLs; no hosted role is changed.

## Why the hosted workflow failed

Supabase's default branch `main` is linked to `arena/019f4801-freeborn`. Its action runs clone and pull successfully, then the migrate step dies. The deprecated branch summary `MIGRATIONS_FAILED` agrees with those action steps. The failure is migration drift, not Vercel, R2 or the applicant UI. The new GitHub Actions `production-replay` job proves the corrected clone/baseline/health/migrate path against the production-like schema. It does not claim that a hosted production run has completed.

At `5ef813df5ee1c139a2ea823f8cd8073ac615e924` all 16 original files passed locally on PostgreSQL 17.6 ([JSON](evidence/pg176-original.json), [log](evidence/pg176-original.log)). The disposable fixture mirrored explicit function grants and the pre-existing ai_agreement column before invoking that runner. This is a historical rehearsal, NOT the production plan. The 12 unrelated backup tables, agent_bridge_requests, managed services and production data are outside this fixture. The new focused pin records the observed function identities, definition/body hashes, explicit ACLs, four tables, summary view, scoped policies and selected columns. No older full catalog fingerprint exists for comparison.

`20261219040000_truth_pilot.sql` belongs only in `nexa-background-engine/migrations/staging/`. Both ledgers lack it. Staging already has the matching RPC and indexes. The staging collector leases ai_pilot_runs, the staging TruthPilot workflow calls the service-only RPC, and the three indexes bound private reviews. The pilot uses the existing jobs, company_investigations, ai_model_requests, ai_pilot_runs and job_investigations tables. `job_ids` is the UUID array from 20261014000200; the rollback test rejects nonmembers and checks successful idempotent no-evidence review. No later production SQL needs these additions. The production replay now checks 15 files (ten historical gaps + five new files) before a separate staging-only test. Never backfill the historical DML on live data.

## Fresh staging AI gate

[PR78-STAGING-AI.md](PR78-STAGING-AI.md) records one fresh automatic provider call and its sealed recovery. This proves staging orchestration and persistence, not production AI readiness.

## Actual deployment triggers

Vercel project `v0-nexa-platform-architecture` has GitHub production branch `arena/019f4801-freeborn`; the current production deployment comes from that ref. Supabase action history also shows production workflow runs from that ref. A merge therefore initiates a production Vercel build and a Supabase production deployment attempt. There is no safe assumption that Supabase can be deferred until after merging.

## Required safe order after explicit approval

1. Keep the hold while refreshing the read-only production ledger, aggregate signature/hash, ACLs, pending file list and backup/PITR restore evidence. If any differ from the pinned baseline, rerun the replay before approval.
2. Review and approve only the five forward files enumerated by `scripts/ci/production_forward.py` as one database release. Schedule a maintenance window and pause affected ingestion/intelligence writers. Do not enable production AI or deploy the staging clock.
3. From the reviewed PR SHA, perform the approved production migration deployment. Do not run it from an unreviewed branch or use migration repair to hide drift. Each successful file must have a ledger entry; any failure stops the release.
4. Independently verify the production aggregate signature and behavior, forced RLS on four tables, invoker view, anonymous/authenticated denials, service grants, applicant-board ownership, and authenticated-only manual-profile execution. Verify existing public job discovery and current production application behavior before merging new application code.
5. Before any merge, demonstrate that the hosted workflow will not replay the ten historical gaps. Unresolved ledger reconciliation blocks merge even after the five forward files. Never assume a no-op or mark missing versions applied without separate review.
6. Verify Vercel READY state and production aliases, sitemap/robots behavior, applicant onboarding, job discovery, employer handoff and private CV behavior. Keep Cloudflare ingestion and production AI as separate approval-gated releases.

## Rollback

- **During migrations:** stop immediately. The failing file rolls back; earlier committed files remain. Stop dependent writers and use a reviewed forward repair. Do not weaken RLS, drop new tables, reset queue state or rewrite migration history. Restore the approved backup only for demonstrated data/schema damage, with a separate recovery authorization.
- **After merge/application failure:** open a revert PR for the application merge commit; Vercel will deploy the reverted application through the normal Git path. Do not roll back compatible additive database schema or relax privacy controls as an application shortcut.
- **Supabase no-op migrate failure:** keep the application on the last verified deployment and investigate the actual action logs. Do not retry blindly or mark versions applied without object-level proof.
- **Worker issue:** production Workers were never cut over by this PR merge. Keep them on their prior verified versions and resolve separately.

## Gates that cannot be proven locally

Actual production migration execution, hosted production action completion, production Vercel promotion, production role behavior with real Supabase JWTs, and a production backup restore remain unexecuted until separately approved. Local and staging evidence narrows risk but cannot prove those gates. The MERGE HOLD must remain until every required gate has actual evidence.
