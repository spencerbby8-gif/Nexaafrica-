# Integration repair log

Base: cee63ae8bbbcb6a973a57d0776edd9c8a0e607f1, the consolidated #73–77 checkpoint. Production ea790d0 is not a deployment target for these tests.

## Intelligence isolation — staging applied, production blocked pending approval

Reversed DDL order left four relations outside the old hardening migration. Reused `supabase/migrations/20261220000000_enforce_intelligence_contract.sql` from the checkpoint. Ran `psql -Xq -v reversed=0 -f scripts/ci/intelligence_contract.sql` and again with `reversed=1` on an isolated PG15 cluster: both passed, including service writes and summary reads, anon/authenticated discovery, private ACL checks and repeated DDL. The reversed test reproduced four missing RLS flags before the fix.

Applied that file plus its ledger row in one transaction to staging only. Independent Management API read-only catalog query: 4/4 forced and enabled, summary security_invoker=true, SELECT denied for anon and authenticated on 5/5, service SELECT on 5/5. Production still needs the approved change. The ten older staging-only versions are not evidence of ten missing schema objects. Do not replay them blindly.

## Residence evidence — b3028b040a2e28cde319e555a203ad656c58a53e

Both `eligibility-evidence.ts` copies accepted mandatory South Africa residence as positive evidence. Added country-specific locks and paired `country-lock.test.ts` cases. Node 22 direct reproduction changed from null restriction/positive evidence to exact restriction/null evidence. Availability is a separate decision.

## Recovery drill and drift gate

No paid PITR. Run `PATH="$(pg_config --bindir):$PATH" bash scripts/recovery/test.sh` with age installed. PG15 synthetic source → custom dump → age → separate socket-only cluster → pg_restore → logical redump matched including ledger, data, ACL, policy, function, trigger and index. Appending a byte failed validation. No hosted user data copied. The synthetic CI workflow needs no secrets.

For operation, provision an offline age identity, input only its public `AGE_RECIPIENT` to a trusted private runner. Configure libpq via protected passfile, `PGHOST`, `PGUSER`, `PGDATABASE`, `PGPORT`, `PGSSLMODE=verify-full`, trusted CA, matching PG17 tools and a dedicated, capacity-checked private rclone `PRIVATE_REMOTE` on existing storage. Schedule `bash scripts/recovery/rotate.sh` daily using cron; alert on nonzero exit or stale generations. Pruning off by default; enable PRUNE_VERIFIED=yes only after independent restores. Keep the identity separate. Run `bash scripts/recovery/restore-test.sh ARCHIVE_DIRECTORY OFFLINE_IDENTITY [REVIEWED_PREREQUISITES_SQL]` on an offline disposable encrypted host. Only restore trusted archives. Supply equivalent roles and extension prerequisites; managed schemas/ownership or ordering differences may prevent a clean comparison. Fail closed. No roles/passwords, WAL, object bytes or platform secrets are protected by a logical DB dump. Loss window since last successful dump. Hosted dump, private remote rotation and hosted restore not certified.

Execute `scripts/recovery/catalog.sql` as a read-only query in each environment, save the JSON arrays privately, then `python3 scripts/recovery/compare.py left.json right.json`. Nonzero means stop, classify differences, rehearse reviewed forward DDL on a restored copy, re-run fingerprints and role checks before any ledger repair. Isolated two-snapshot test caught exactly an added column and test ledger row, identical inputs passed. Initial production vs staging (after security contract): 13 production-only and 4 staging-only public relations, 8 common relation differences, changed set_posted_at_default(), ten pre-existing ledger gaps plus new staging contract. Never replicate backup tables or staging pilot tables just to force parity. No historical ledger mutation.
