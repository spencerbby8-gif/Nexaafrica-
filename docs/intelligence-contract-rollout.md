# Intelligence permission contract — gated rollout

Scope: four internal relations and the invoker summary only. No job data mutations, job policy edits, scheduler changes or ledger repairs. Do not auto-apply on merge. The database owner and release reviewer must sign off separately. Keep deployment evidence in private release records, not the PR.

## Rehearsal

On a disposable PostgreSQL 15+ cluster as postgres with uuid-ossp available, from repository root, run `psql -X -v reversed=1 -f scripts/ci/intelligence_contract.sql` and repeat with `reversed=0`. Use a clean cluster with no application roles and an empty database. Both runs must end successfully. This is a targeted fixture, not the full schema test. Also run the full Supabase migration validation workflow against a clean stack. Confirm all required relations exist; missing objects are a release blocker, not a reason to mark the migration applied.

## Preflight and recovery (database owner)

1. Pin the reviewed commit and SQL checksum. Record project, branch, ledger versions and applied statements, catalog owner, relation kinds, grants including columns, role membership, policies, view definition/options and dependent objects privately. Confirm no additional application roles are granted access. Confirm the intended owner and service role semantics. Review public discovery separately; do not broaden its contract here.
2. Require a fresh encrypted, access-controlled backup including data, schema, ownership, ACLs, role definitions and migration history. Record backup ID, UTC cutoff, checksum, retention, recovery operator and accepted RPO/RTO. Restore to an isolated instance and compare schema, grants and data counts before approval. No verified restore or no explicit approval means STOP.
3. Apply to isolated staging first using the normal versioned migration runner. Check committed state from a new connection, role-specific app flows and logs. Run a known fixture through ingest, discovery and intelligence. Confirm idempotent reprocessing. Archive test output. Require independent review of the actual catalog and behavior, not just history.
4. Schedule a quiet window. Pause writers, record outstanding work, and repeat preflight. Run the reviewed forward migration once under the approved migration owner. No automatic retries. On timeout or unknown response, inspect transaction/ledger/catalog status before deciding how to proceed. A statement failure must not be marked applied.
5. If postconditions fail after commit, keep affected paths paused. Prefer a reviewed forward correction for the service path; do not restore broad client grants or disable RLS. For wider failure restore the verified backup in isolation, reconcile later writes by durable IDs and seek separate cutover approval. Never overwrite live records wholesale.

## Acceptance evidence (independent reviewer)

- Fresh catalog snapshot: each private table has RLS enabled, expected owner and policies; view is security_invoker=true with expected dependencies. No PUBLIC, anonymous or authenticated direct, inherited or column grants. Check effective privileges independently. Service has SELECT/INSERT/UPDATE/DELETE on tables, SELECT only on summary; no extra maintenance privileges. Discovery policy is unchanged.
- Separate anonymous and signed-in application discovery checks; service ingestion, processing, summary and replay checks. Capture only sanitized outputs, timestamps, commit, fixture counts and trace IDs. No live data in test artifacts.
- Resume writers in a bounded batch after acceptance. Inspect queue outcomes and processing errors before restoring normal traffic. Any failed gate blocks promotion.
