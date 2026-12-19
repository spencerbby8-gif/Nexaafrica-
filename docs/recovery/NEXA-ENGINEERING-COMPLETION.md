# Integration repair log

Base: cee63ae8bbbcb6a973a57d0776edd9c8a0e607f1, the consolidated #73–77 checkpoint. Production ea790d0 is not a deployment target for these tests.

## Intelligence isolation — staging applied, production blocked pending approval

Reversed DDL order left four relations outside the old hardening migration. Reused `supabase/migrations/20261220000000_enforce_intelligence_contract.sql` from the checkpoint. Ran `psql -Xq -v reversed=0 -f scripts/ci/intelligence_contract.sql` and again with `reversed=1` on an isolated PG15 cluster: both passed, including service writes and summary reads, anon/authenticated discovery, private ACL checks and repeated DDL. The reversed test reproduced four missing RLS flags before the fix.

Applied that file plus its ledger row in one transaction to staging only. Independent Management API read-only catalog query: 4/4 forced and enabled, summary security_invoker=true, SELECT denied for anon and authenticated on 5/5, service SELECT on 5/5. Production still needs the approved change. The ten older staging-only versions are not evidence of ten missing schema objects. Do not replay them blindly.
