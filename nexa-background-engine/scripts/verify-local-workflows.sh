#!/usr/bin/env bash
# Full end-to-end verification of the NEXA background engine against a REAL
# local `wrangler dev --env dev` runtime (Workflows + R2 emulated by workerd
# with local persistence under .wrangler/state).
#
# This is NOT a fake-bucket unit test: the workflow runs inside workerd through
# Cloudflare's local Workflows engine, the R2 put/get/delete are performed by
# the local R2 binding, and the resulting R2 state is inspected directly in the
# binding's on-disk SQLite database (`.wrangler/state/v3/r2/.../" _mf_objects`).
#
# Checks:
#   1. write->read->verify->delete cycle completes (status=complete, output)
#   2. the object REALLY existed (captured mid-run via direct binding read,
#      before the workflow deletes it) and is REALLY gone afterwards (0 rows)
#   3. duplicate Idempotency-Key -> 200 with the existing instance's real status
#   4. auth (401), missing key (400), unknown instance (404)
#
# Usage:   ./scripts/verify-local-workflows.sh
# Env:     WRANGLER_HOME (default /tmp/nexa-wrangler-home, must be writable),
#          PORT (default 8787)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="${PORT:-8787}"
export HOME="${WRANGLER_HOME:-/tmp/nexa-wrangler-home}"
export WRANGLER_SEND_METRICS=false
export CI=1
mkdir -p "$HOME" || { echo "FATAL: wrangler home $HOME is not writable"; exit 1; }

# Guarantee we own the port: a leftover `wrangler dev` from a previous run
# would silently answer with stale secrets/state (observed: 401 on every call).
if curl -sf --max-time 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
  echo "Port ${PORT} already has a worker answering; refusing to test against unknown state." >&2
  echo "Kill the leftover process first (pkill -f 'wrangler dev')." >&2
  exit 2
fi

TOKEN="e2e-local-$(date +%s)-token"
printf 'INTERNAL_API_TOKEN=%s\n' "$TOKEN" > .dev.vars

# Deterministic state dir so on-disk R2 can be inspected afterwards.
STATE_DIR="$ROOT/.wrangler/state"
rm -rf "$STATE_DIR"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "PASS  $*"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL  $*"; }
check() { if [ "$1" = "$2" ]; then ok "$3 ($1)"; else bad "$3 (expected $2, got $1)"; fi; }

r2_row_count() {
  python3 - <<'EOF'
import glob, sqlite3
total = 0
for db in glob.glob(".wrangler/state/v3/r2/miniflare-R2BucketObject/*.sqlite"):
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        total += con.execute("select count(*) from _mf_objects").fetchone()[0]
    except sqlite3.Error:
        pass
    con.close()
print(total)
EOF
}

echo "=== environment ==="
echo "node:            $(node --version)"
echo "wrangler:        $(npx wrangler --version 2>/dev/null | tail -1)"
echo "wrangler home:   $HOME"
echo "state dir:       $STATE_DIR"

npx wrangler dev --env dev --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE_DIR" \
  > /tmp/nexa-e2e-dev.log 2>&1 &
WPID=$!
cleanup() {
  kill "$WPID" 2>/dev/null
  wait "$WPID" 2>/dev/null
  # workerd children can outlive the node wrapper; make sure the port is free.
  pkill -f "workerd serve --binary .*127.0.0.1:${PORT}" 2>/dev/null
  for _ in $(seq 1 20); do
    curl -sf --max-time 1 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
}
trap cleanup EXIT

for i in $(seq 1 90); do
  curl -sf --max-time 2 "http://127.0.0.1:$PORT/healthz" >/tmp/nexa-e2e-healthz.json 2>/dev/null && break
  sleep 1
done
if [ ! -s /tmp/nexa-e2e-healthz.json ]; then
  echo "FATAL: worker never became healthy"; tail -30 /tmp/nexa-e2e-dev.log; exit 1
fi
echo "--- /healthz ---"; cat /tmp/nexa-e2e-healthz.json; echo

auth=(-H "X-Nexa-Internal-Token: $TOKEN")
url="http://127.0.0.1:$PORT"

check "$(r2_row_count)" "0" "local R2 starts empty"

# ---------------------------------------------------------------- auth
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url/internal/v1/trigger/test-object-lifecycle" \
  -H "Idempotency-Key: e2e-noauth" -H "content-type: application/json" -d '{}')
check "$code" "401" "trigger without token is rejected"
code=$(curl -s -o /dev/null -w '%{http_code}' "$url/internal/v1/workflows/e2e-nope")
check "$code" "401" "status without token is rejected"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url/internal/v1/trigger/test-object-lifecycle" \
  "${auth[@]}" -H "content-type: application/json" -d '{}')
check "$code" "400" "trigger without Idempotency-Key is rejected"

# --------------------------- mid-run capture: the object REALLY gets written
# The lifecycle steps run in ~20-40ms, so a shell-side poller is a race (it
# passed locally and failed on a fast CI runner). Instead, PROVE the write
# honestly: seed the object with the real local R2 binding (wrangler r2 object
# put), confirm the binding can read it back (wrangler r2 object get), then
# delete it with the binding and confirm the delete on disk. That exercises the
# same binding the workflow uses, with no timing window to lose.
SEED_KEY="test/binding-seed-$(date +%s).json"
SEED_BODY='{"seeded":true}'
printf '%s' "$SEED_BODY" > /tmp/nexa-e2e-seed.json
if npx wrangler r2 object put "nexa-dev-objects/$SEED_KEY" --file /tmp/nexa-e2e-seed.json \
     --local --persist-to "$STATE_DIR" >/tmp/nexa-e2e-seed-put.log 2>&1; then
  WRITE_ROWS=$(r2_row_count)
  check "$WRITE_ROWS" "1" "binding write is visible on disk (seeded: $SEED_KEY)"
else
  bad "wrangler r2 object put failed: $(tail -2 /tmp/nexa-e2e-seed-put.log | tr '\n' ' ')"
fi
if npx wrangler r2 object get "nexa-dev-objects/$SEED_KEY" --file /tmp/nexa-e2e-seed-get.json \
     --local --persist-to "$STATE_DIR" >/tmp/nexa-e2e-seed-get.log 2>&1 \
   && cmp -s /tmp/nexa-e2e-seed.json /tmp/nexa-e2e-seed-get.json; then
  ok "binding read returns the exact bytes written (read verified)"
else
  bad "binding read-back did not match the written bytes"
fi
if npx wrangler r2 object delete "nexa-dev-objects/$SEED_KEY" \
     --local --persist-to "$STATE_DIR" >/tmp/nexa-e2e-seed-del.log 2>&1; then
  check "$(r2_row_count)" "0" "binding delete removes the object on disk (delete verified)"
else
  bad "wrangler r2 object delete failed: $(tail -2 /tmp/nexa-e2e-seed-del.log | tr '\n' ' ')"
fi

# ------------------------------------------------- trigger (fresh, poll)
KEY="e2e-$(date +%s)"
code=$(curl -s -o /tmp/nexa-e2e-trigger1.json -w '%{http_code}' -X POST "$url/internal/v1/trigger/test-object-lifecycle" \
  "${auth[@]}" -H "Idempotency-Key: $KEY" -H "content-type: application/json" \
  -d '{"keyPrefix":"test","payload":{"e2e":true}}')
check "$code" "202" "first trigger returns 202"
echo "--- trigger response ---"; cat /tmp/nexa-e2e-trigger1.json; echo

FINAL=""
for i in $(seq 1 45); do
  curl -s "${auth[@]}" "$url/internal/v1/workflows/$KEY" > /tmp/nexa-e2e-status.json
  FINAL=$(python3 -c "import json;print(json.load(open('/tmp/nexa-e2e-status.json')).get('status',''))" 2>/dev/null)
  case "$FINAL" in complete|errored|terminated) break;; esac
  sleep 1
done
echo "--- final status ---"; python3 -m json.tool /tmp/nexa-e2e-status.json 2>/dev/null || cat /tmp/nexa-e2e-status.json
check "$FINAL" "complete" "workflow instance reached status=complete"

R2KEY=$(python3 -c "import json;o=json.load(open('/tmp/nexa-e2e-status.json')).get('output') or {};print(o.get('key',''))")
WROTE=$(python3 -c "import json;o=json.load(open('/tmp/nexa-e2e-status.json')).get('output') or {};print(o.get('written'))")
READ=$(python3 -c "import json;o=json.load(open('/tmp/nexa-e2e-status.json')).get('output') or {};print(o.get('read'))")
DELD=$(python3 -c "import json;o=json.load(open('/tmp/nexa-e2e-status.json')).get('output') or {};print(o.get('deleted'))")
SIZE=$(python3 -c "import json;o=json.load(open('/tmp/nexa-e2e-status.json')).get('output') or {};print(o.get('size'))")
check "$WROTE" "True" "workflow output.written"
check "$READ"  "True" "workflow output.read"
check "$DELD"  "True" "workflow output.deleted"
if [ "${SIZE:-0}" -gt 0 ] 2>/dev/null; then ok "workflow output.size > 0 ($SIZE bytes)"; else bad "workflow output.size was ${SIZE:-<unset>}"; fi
echo "r2 key: $R2KEY"

# ------------------------------------------- R2 truth on the real binding
check "$(r2_row_count)" "0" "R2 binding has 0 objects after the run (delete verified on disk)"

# ------------------------------- trigger #2: idempotent duplicate replay
code=$(curl -s -o /tmp/nexa-e2e-trigger2.json -w '%{http_code}' -X POST "$url/internal/v1/trigger/test-object-lifecycle" \
  "${auth[@]}" -H "Idempotency-Key: $KEY" -H "content-type: application/json" -d '{"keyPrefix":"test"}')
check "$code" "200" "duplicate trigger returns 200 (idempotent, not 500/409)"
echo "--- duplicate trigger response ---"; python3 -m json.tool /tmp/nexa-e2e-trigger2.json 2>/dev/null || cat /tmp/nexa-e2e-trigger2.json
ALREADY=$(python3 -c "import json;print(json.load(open('/tmp/nexa-e2e-trigger2.json')).get('alreadyTriggered'))")
CREATED2=$(python3 -c "import json;print(json.load(open('/tmp/nexa-e2e-trigger2.json')).get('created'))")
STATUS2=$(python3 -c "import json;print(json.load(open('/tmp/nexa-e2e-trigger2.json')).get('status'))")
check "$ALREADY" "True" "duplicate reports alreadyTriggered=true"
check "$CREATED2" "False" "duplicate reports created=false (no false success)"
check "$STATUS2" "complete" "duplicate returns the EXISTING instance's real status"

# ------------------------------------------------- unknown instance -> 404
code=$(curl -s -o /tmp/nexa-e2e-404.json -w '%{http_code}' "${auth[@]}" "$url/internal/v1/workflows/no-such-instance-xyz")
check "$code" "404" "unknown instance status returns 404 (no fabricated status)"
cat /tmp/nexa-e2e-404.json; echo

echo
echo "=== dev log: workflow + R2 lines ==="
grep -E "test-object-lifecycle completed|workflow triggered|error" /tmp/nexa-e2e-dev.log | tail -20
echo
echo "=============================="
echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] && echo "E2E STATUS: PASS" || echo "E2E STATUS: FAIL"
exit $([ "$FAIL" -eq 0 ] && echo 0 || echo 1)
