#!/bin/bash
set -euo pipefail

OUTPUT_DIR="${1:?outputDir required}"
INSTANCE_ID="${2:?instanceId required}"
START="${3:-1}"
END="${4:-556}"
PREFIX="shadow/greenhouse-cloudflare/${INSTANCE_ID}"
BUCKET="nexa-dev-objects"

export PATH="/tmp/node-v22.24.0-linux-x64/bin:$PATH"
export HOME="/tmp/nexa-wrangler-home"
export CLOUDFLARE_API_TOKEN
cd /home/user/nexaafrica/nexa-background-engine

ok=0
fail=0
total=0

for i in $(seq "$START" "$END"); do
  f="$OUTPUT_DIR/item-${i}.json"
  if [ ! -f "$f" ]; then continue; fi
  key="${PREFIX}/item-${i}.json"
  total=$((total + 1))
  if node node_modules/.bin/wrangler r2 object put "$BUCKET/$key" --env staging --remote --file "$f" >/dev/null 2>&1; then
    ok=$((ok + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: item-${i}.json"
  fi
  if (( total % 20 == 0 )); then
    echo "Progress: $ok ok, $fail fail, $total total"
  fi
done

echo "=== Complete: $ok ok, $fail fail, $total total ==="
