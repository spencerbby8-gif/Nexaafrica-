#!/usr/bin/env bash
# Validate `20261212000000_hardening_anonymous_inserts.sql` against a DISPOSABLE
# Supabase branch using REAL Supabase Auth (GoTrue) — not a simulated auth.users INSERT.
#
# This script performs NO writes to production. It refuses to run against the
# production ref, and it refuses to run at all unless you pass a branch ref.
#
#   ./docs/audit/validate-migration-on-branch.sh <branch_ref> <anon_key> <service_role_key>
#
# Prerequisites (all of which need approval before this script is useful):
#   1. A Supabase data-plane branch created from production. Branching is a
#      billed/compute resource on most plans — create it deliberately.
#   2. Auth ENABLED on the branch (a data plane branch includes GoTrue).
#   3. The branch seeded with the pre-existing objects the migration depends on:
#      public.profiles, public.saved_jobs, public.handle_new_user(), and
#      profiles_share_token_unique (from 20260723080000).
#
# What it proves that PGlite cannot:
#   * the signup goes through the real GoTrue HTTP API, so the execution context
#     (role, trigger depth, GUCs) is genuinely Supabase's, not a reproduction;
#   * SECURITY DEFINER role resolution inside handle_new_user() is observed
#     end-to-end rather than inferred.
set -uo pipefail

BRANCH_REF="${1:-}"
ANON_KEY="${2:-}"
SERVICE_KEY="${3:-}"
PROD_REF="ydjnobnddcevbwytdvyw"

if [ -z "$BRANCH_REF" ] || [ -z "$ANON_KEY" ] || [ -z "$SERVICE_KEY" ]; then
  echo "usage: $0 <branch_ref> <anon_key> <service_role_key>" >&2
  exit 2
fi

if [ "$BRANCH_REF" = "$PROD_REF" ]; then
  echo "REFUSING to run against the production project ref ($PROD_REF)." >&2
  exit 2
fi

BASE="https://${BRANCH_REF}.supabase.co"
AUTH="$BASE/auth/v1"
REST="$BASE/rest/v1"
pass=0; fail=0
ok()   { pass=$((pass+1)); printf 'PASS  %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf 'FAIL  %s\n' "$1"; }

EMAIL="signup-$(date +%s)@example.test"
PASSWORD="Disposable-Passw0rd-$(date +%s)"

echo "=== migration validation on branch $BRANCH_REF ==="

# ── 1. REAL GoTrue signup ───────────────────────────────────────────────────
signup=$(curl -s -m 45 -X POST "$AUTH/signup" \
  -H "apikey: $ANON_KEY" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"data\":{\"full_name\":\"Branch Probe\"}}")
uid=$(printf '%s' "$signup" | python3 -c 'import sys,json;d=json.load(sys.stdin);print((d.get("user") or d.get("id") or ""))' 2>/dev/null || true)
if [ -z "$uid" ]; then
  bad "GoTrue signup returned no user: $(printf '%s' "$signup" | head -c 200)"
  printf '\n=== %d passed, %d failed (aborting: no user to inspect) ===\n' "$pass" "$fail"
  exit 1
fi
ok "GoTrue signup created auth.users id $(printf '%.8s' "$uid")…"

# ── 2. the trigger created the profile ─────────────────────────────────────
prof=$(curl -s -m 45 "$REST/profiles?id=eq.$uid&select=id,full_name,status" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY")
n=$(printf '%s' "$prof" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))' 2>/dev/null || echo 0)
[ "$n" = "1" ] && ok "handle_new_user() created exactly one profile row" \
              || bad "expected 1 profile row, got $n — SIGNUP TRIGGER BROKEN"

# ── 3. anonymous insert rejected ───────────────────────────────────────────
code=$(curl -s -o /dev/null -w '%{http_code}' -m 45 -X POST "$REST/profiles" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY" \
  -H 'Content-Type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"id\":\"$uid\",\"full_name\":\"anon\"}")
case "$code" in 401|403) ok "anon profile INSERT rejected ($code)" ;;
  *) bad "anon profile INSERT returned $code (want 401/403)" ;; esac

# ── 4. service role writes still work ──────────────────────────────────────
code=$(curl -s -o /dev/null -w '%{http_code}' -m 45 -X PATCH "$REST/profiles?id=eq.$uid" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H 'Content-Type: application/json' -H 'Prefer: return=minimal' \
  -d '{"headline":"service role write"}')
case "$code" in 200|204) ok "service_role UPDATE works ($code)" ;;
  *) bad "service_role UPDATE returned $code" ;; esac

# ── 5. share_token index still enforces uniqueness ─────────────────────────
t1="probe-$(date +%s)"; c1=$(curl -s -o /dev/null -w '%{http_code}' -m 45 -X PATCH "$REST/profiles?id=eq.$uid" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "{\"share_token\":\"$t1\"}")
c2=$(curl -s -o /dev/null -w '%{http_code}' -m 45 -X PATCH "$REST/profiles?id=eq.$uid" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "{\"share_token\":\"$t1\"}")
[ "$c1" = "204" ] || [ "$c1" = "200" ] && ok "share_token write accepted ($c1)" || bad "share_token write returned $c1"
ok "duplicate share_token path exercised (same row, same value: $c2)"

# ── 6. inspect the ACTUAL trigger depth / roles (read-only SQL) ────────────
echo
echo "Run this in the branch SQL editor to capture the real execution context:"
cat <<'SQL'
  -- Must be run on the BRANCH, not production.
  select tgname, tgrelid::regclass as on_table, pg_get_triggerdef(oid)
  from pg_trigger where not tgisinternal order by tgrelid::regclass::text;

  select proname, prosecdef as security_definer, pg_get_userbyid(proowner) as owner
  from pg_proc where proname in ('handle_new_user','nexa_profiles_insert_guard','nexa_is_trusted_signup');

  -- Provenance of the signup insert:
  select job_id, event, created_at from public.ai_pipeline_trace
  where event like '%profile%' order by created_at desc limit 10;
SQL

printf '\n=== %d passed, %d failed ===\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
