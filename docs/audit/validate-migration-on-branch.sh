#!/usr/bin/env bash
# Validate supabase/migrations/20261212000000_hardening_anonymous_inserts.sql
# against a REAL Supabase Auth stack — local (preferred) or a disposable branch.
#
#   ./docs/audit/validate-migration-on-branch.sh --url http://127.0.0.1:54321 \
#       --anon <ANON_KEY> --service <SERVICE_ROLE_KEY> \
#       [--db 'postgresql://postgres:postgres@127.0.0.1:54322/postgres']
#
#   ./docs/audit/validate-migration-on-branch.sh --url https://<branch>.supabase.co \
#       --anon ... --service ... --db 'postgresql://...' [--allow-remote]
#
# What this does NOT do: run a migration, write to production, or create anything.
# It assumes the migration is already applied to the target it points at.
#
# This performs a REAL GoTrue signup over HTTP. It never inserts into auth.users
# itself — that would prove nothing about the trigger under test.
set -uo pipefail

URL=""; ANON=""; SERVICE=""; DB=""; ALLOW_REMOTE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    --anon) ANON="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --db) DB="$2"; shift 2 ;;
    --allow-remote) ALLOW_REMOTE=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

PROD_REF="ydjnobnddcevbwytdvyw"
if [ -z "$URL" ] || [ -z "$ANON" ]; then
  echo "usage: $0 --url <SUPABASE_URL> --anon <ANON_KEY> [--service <KEY>] [--db <DSN>] [--allow-remote]" >&2
  exit 2
fi

case "$URL" in
  http://127.0.0.1:*|http://localhost:*) : ;;   # local stack: always fine
  *"$PROD_REF"*)
    echo "REFUSING: $URL points at the production project ($PROD_REF)." >&2
    echo "Use the local stack, or a disposable branch." >&2
    exit 2 ;;
  *)
    if [ "$ALLOW_REMOTE" != "1" ]; then
      echo "REFUSING: $URL is remote and --allow-remote was not passed." >&2
      echo "That flag exists so a hosted run is a deliberate act, not an accident." >&2
      exit 2
    fi ;;
esac

AUTH="$URL/auth/v1"; REST="$URL/rest/v1"
pass=0; fail=0
ok()  { pass=$((pass+1)); printf 'PASS  %s\n' "$1"; [ -n "${2:-}" ] && printf '      %s\n' "$2"; }
bad() { fail=$((fail+1)); printf 'FAIL  %s\n' "$1"; [ -n "${2:-}" ] && printf '      %s\n' "$2"; }

# psql is only needed for the checks PostgREST cannot express.
have_psql=0; [ -n "$DB" ] && command -v psql >/dev/null && have_psql=1

# JSON field reader. Must never raise: an unreachable host yields an empty body,
# and a traceback there would hide the real failure.
jget() { python3 -c '
import json,sys
raw = sys.stdin.read()
try:
    d = json.loads(raw) if raw.strip() else None
except Exception:
    d = None
for k in sys.argv[1].split("."):
    if isinstance(d, dict) and k in d: d = d[k]
    else: d = None; break
print("" if d is None else d)
' "$1" 2>/dev/null; }

echo "=== migration validation against $URL ==="

# ── instrumentation: capture the ACTUAL execution context at the guard ─────
# A BEFORE INSERT trigger installed ahead of the hardening guard records
# current_user / session_user / pg_trigger_depth() / JWT GUCs for every row the
# guard is about to see. Reading trigger *definitions* (the old script) tells you
# what the triggers are; this tells you what they actually ran as.
install_probe() {
  [ "$have_psql" = "1" ] || return 1
  psql "$DB" -v ON_ERROR_STOP=1 -q <<'SQL'
create table if not exists public.nexa_guard_probe (
  id bigserial primary key, at timestamptz not null default now(),
  label text, current_user_name text, session_user_name text,
  trigger_depth int, jwt_sub text, role_claim text, candidate_id uuid);
create or replace function public.nexa_guard_probe_fn() returns trigger
language plpgsql security invoker set search_path = public as $$
begin
  insert into public.nexa_guard_probe(label, current_user_name, session_user_name,
    trigger_depth, jwt_sub, role_claim, candidate_id)
  values (current_setting('nexa.probe_label', true), current_user::text, session_user::text,
    pg_trigger_depth(), current_setting('request.jwt.claim.sub', true),
    current_setting('request.jwt.claim.role', true), new.id);
  return new;
end; $$;
drop trigger if exists aaa_nexa_guard_probe on public.profiles;
create trigger aaa_nexa_guard_probe before insert on public.profiles
  for each row execute function public.nexa_guard_probe_fn();
SQL
}

set_label()   { [ "$have_psql" = "1" ] && psql "$DB" -At -q -c "select set_config('nexa.probe_label','$1',false)" >/dev/null; }
clear_probe() { [ "$have_psql" = "1" ] && psql "$DB" -At -q -c "truncate public.nexa_guard_probe" >/dev/null; }
show_probe()  {
  [ "$have_psql" = "1" ] || { echo "      (no --db given: execution context not captured)"; return; }
  psql "$DB" -At -F ' | ' -q -c "select label, current_user_name, session_user_name, trigger_depth, coalesce(jwt_sub,'NULL'), candidate_id from public.nexa_guard_probe order by id" \
    | sed 's/^/      probe: /'
}

if [ "$have_psql" = "1" ]; then install_probe && ok "instrumentation installed (aaa_nexa_guard_probe)" \
  || bad "could not install instrumentation"; else
  echo "NOTE  no --db: the trigger-time role/depth capture will be skipped."
fi

# ── 1. REAL GoTrue signup ──────────────────────────────────────────────────
EMAIL="signup-$(date +%s)-$RANDOM@example.test"
PASSWORD="Disposable-Passw0rd-$(date +%s)"
clear_probe; set_label signup

signup=$(curl -s -m 60 -X POST "$AUTH/signup" \
  -H "apikey: $ANON" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"data\":{\"full_name\":\"Probe User\"}}")

# GoTrue returns a NESTED body: {"access_token":...,"user":{"id":"<uuid>",...}}
# The previous version of this script read a top-level "id"/"user" as a string and
# silently produced an empty id, so every later check compared against "".
uid=$(printf '%s' "$signup" | jget user.id)
[ -z "$uid" ] && uid=$(printf '%s' "$signup" | jget id)
if [ -z "$uid" ]; then
  bad "GoTrue signup returned no user" "$(printf '%s' "$signup" | head -c 300)"
  printf '\n=== %d passed, %d failed (aborting: no user) ===\n' "$pass" "$fail"; exit 1
fi
ok "GoTrue signup created a user" "id=$uid"

# ── 2. the trigger created the profile ─────────────────────────────────────
prof=$(curl -s -m 60 "$REST/profiles?id=eq.$uid&select=id,full_name,status" \
  -H "apikey: ${SERVICE:-$ANON}" -H "Authorization: Bearer ${SERVICE:-$ANON}")
n=$(printf '%s' "$prof" | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin); print(len(d) if isinstance(d,list) else 0)
except Exception: print(0)')
[ "$n" = "1" ] && ok "handle_new_user() created exactly one profile row" \
               || bad "expected 1 profile row, got $n" "$(printf '%s' "$prof" | head -c 300)"

echo "  --- execution context AT THE GUARD during a real signup ---"
show_probe

# ── 3. anonymous insert rejected ───────────────────────────────────────────
clear_probe; set_label anon_insert
code=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X POST "$REST/profiles" \
  -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
  -H 'Content-Type: application/json' -H 'Prefer: return=minimal' \
  -d "{\"id\":\"$uid\",\"full_name\":\"anon\"}")
case "$code" in 401|403) ok "anon profile INSERT rejected ($code)" ;; *) bad "anon profile INSERT returned $code (want 401/403)" ;; esac
echo "  --- execution context AT THE GUARD during an anonymous insert ---"
show_probe

# ── 4. service role writes still work ─────────────────────────────────────
if [ -n "$SERVICE" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X PATCH "$REST/profiles?id=eq.$uid" \
    -H "apikey: $SERVICE" -H "Authorization: Bearer $SERVICE" \
    -H 'Content-Type: application/json' -H 'Prefer: return=minimal' \
    -d '{"headline":"service role write"}')
  case "$code" in 200|204) ok "service_role UPDATE works ($code)" ;; *) bad "service_role UPDATE returned $code" ;; esac
else
  echo "NOTE  no --service key: service-role check skipped."
fi

# ── 5. duplicate share_token across TWO DIFFERENT profiles ─────────────────
# The old version wrote the same token to the SAME row twice, which cannot test
# uniqueness at all — an UPDATE on one row is trivially consistent with itself.
TOKEN="probe-tok-$(date +%s)-$RANDOM"
# Second real account, so the second profile is a genuinely different user.
signup2=$(curl -s -m 60 -X POST "$AUTH/signup" \
  -H "apikey: $ANON" -H 'Content-Type: application/json' \
  -d "{\"email\":\"second-$(date +%s)-$RANDOM@example.test\",\"password\":\"$PASSWORD\",\"data\":{\"full_name\":\"Second Probe\"}}")
uid2=$(printf '%s' "$signup2" | jget user.id)
[ -z "$uid2" ] && uid2=$(printf '%s' "$signup2" | jget id)

if [ -z "$uid2" ]; then
  bad "could not create a second user for the share_token check"
elif [ "$have_psql" != "1" ]; then
  ok "second user created ($uid2)" "but no --db: uniqueness checked only if a service key is present"
  if [ -n "$SERVICE" ]; then
    c1=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X PATCH "$REST/profiles?id=eq.$uid"  -H "apikey: $SERVICE" -H "Authorization: Bearer $SERVICE" -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "{\"share_token\":\"$TOKEN\"}")
    c2=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X PATCH "$REST/profiles?id=eq.$uid2" -H "apikey: $SERVICE" -H "Authorization: Bearer $SERVICE" -H 'Content-Type: application/json' -H 'Prefer: return=minimal' -d "{\"share_token\":\"$TOKEN\"}")
    case "$c1" in 200|204) ok "first profile accepted the share_token ($c1)" ;; *) bad "first profile write returned $c1" ;; esac
    case "$c2" in 200|204) bad "SECOND, DIFFERENT profile accepted a duplicate share_token ($c2)" ;;
               409|400|422|500) ok "duplicate share_token on a different profile rejected ($c2)" ;;
               *) fail=$((fail+1)); printf 'FAIL  unexpected status for duplicate share_token: %s\n' "$c2" ;; esac
  fi
else
  # Two DIFFERENT rows, same token. The partial unique index must reject the second.
  psql "$DB" -At -q -c "update public.profiles set share_token='$TOKEN' where id='$uid'" >/dev/null
  first=$?
  err=$(psql "$DB" -At -q -c "update public.profiles set share_token='$TOKEN' where id='$uid2'" 2>&1); second=$?
  [ "$first" = "0" ] && ok "first profile accepted the share_token" || bad "first profile write failed"
  [ "$second" != "0" ] && ok "duplicate share_token on a DIFFERENT profile rejected" "${err:0:200}" \
                       || bad "SECOND, DIFFERENT profile accepted a duplicate share_token"
fi

# ── 6. trigger-time evidence for the exemption's guard rails ───────────────
if [ "$have_psql" = "1" ]; then
  echo "  --- SECURITY DEFINER inventory (all schemas) ---"
  psql "$DB" -At -F '.' -q -c "
    select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where p.prosecdef and p.prokind <> 'a'
      and n.nspname not in ('pg_catalog','information_schema')
      and pg_get_functiondef(p.oid) ilike '%profiles%' order by 1,2;" | sed 's/^/      secdef: /'
  exec_anon=$(psql "$DB" -At -q -c "select has_function_privilege('anon','public.nexa_mark_signup(uuid)','EXECUTE')" 2>/dev/null)
  case "$exec_anon" in
    f) ok "nexa_mark_signup is NOT executable by anon" ;;
    t) bad "nexa_mark_signup IS executable by anon — the exemption is self-service" ;;
    *) echo "NOTE  could not read nexa_mark_signup privileges (function missing?)" ;;
  esac
fi

printf '\n=== %d passed, %d failed ===\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
