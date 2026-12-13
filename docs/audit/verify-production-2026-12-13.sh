#!/usr/bin/env bash
# NEXA production verification — v2 (2026-12-13)
#
# Read-only. Issues GETs only. Never calls the pipeline routes with a credential,
# never writes to the database. Safe to run against production or a preview.
#
# Usage:
#   ./verify-production-2026-12-13.sh https://<preview>.vercel.app
#   ZERO_TOLERANCE=1 ./verify-production-2026-12-13.sh https://...   # strict: any AI veto violation fails
#   EXPECT_JOBS=100 ./verify-production-2026-12-13.sh ...            # optionally pin a count
#
# WHY THIS REPLACED THE 89-JOB BASELINE
# ---------------------------------------------------------------------------
# The old script pinned feed=89 / sitemap=89. Production ingestion resumed on
# 2026-12-13 04:56Z and the corpus now grows daily, so pinned counts produced
# five "failures" that were pure drift and masked the one real defect. v2
# asserts INVARIANTS that must hold at any corpus size:
#
#   HARD (a failure blocks release)
#     - public surfaces 200; feed non-empty, no duplicate ids
#     - every URL the sitemap advertises renders 200 (crawl safety)
#     - no slug from the restricted denylist appears in the sitemap
#     - a pristine `restricted` control stays 404
#     - pipeline routes refuse unauthenticated callers
#
#   CONTRACT (counts, reported not pinned)
#     - seo-status roles/rolesIndexable are non-zero and mutually coherent
#
#   ADVISORY (verdict churn, exit code unaffected)
#     - slugs whose AI verdict flipped to `unknown` and became public again.
#       `unknown` is NEUTRAL by contract (lib/jobs/public-policy.ts ->
#       isAiDisqualified), so a 200 here is compliant with the predicate. It is
#       reported because it deserves review, not because it is a regression.
#
# Exit code 0 = no HARD or CONTRACT failure. 1 = at least one failed.

set -uo pipefail

BASE="${1:-https://v0-nexaafrica.vercel.app}"
BASE="${BASE%/}"
EXPECT_JOBS="${EXPECT_JOBS:-auto}"
ZERO_TOLERANCE="${ZERO_TOLERANCE:-0}"
DETAIL_SLUG="${DETAIL_SLUG:-data-scientist-fraud-moniepoint-africa}"

# Slugs that must never be publicly reachable: their AI verdict is decisively
# `restricted` and no re-verification has abstained over them.
DENYLIST_SLUGS=(
  "senior-solutions-architect-germany-remote-grafana-labs-germany"
)
# Slugs whose restriction was overwritten by an abstaining (`unknown`) verdict.
# Advisory: the public predicate treats `unknown` as neutral on purpose.
CHURNED_SLUGS=(
  "senior-project-manager-mat-cover-gpc-africa"
)

pass=0; fail=0; note=0
ok()   { pass=$((pass+1)); printf 'PASS  %s\n' "$*"; }
bad()  { fail=$((fail+1)); printf 'FAIL  %s\n' "$*"; }
info() { note=$((note+1)); printf 'NOTE  %s\n' "$*"; }
code() { curl -s -o /dev/null -w '%{http_code}' -m 45 "$1"; }
# Method-aware variant: the AI processing endpoint is POST-only, so its negative
# checks must use the method the contract actually allows.
code_post() { curl -s -o /dev/null -w '%{http_code}' -m 45 -X POST "$1"; }
code_allow() { curl -s -o /dev/null -D - -m 45 "$1" 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="allow:"{print $2}'; }

printf '=== NEXA production verification v2 ===\nhost: %s\nzero_tolerance=%s\n\n' "$BASE" "$ZERO_TOLERANCE"

# 1. Page surfaces
for p in "/" "/jobs" "/companies"; do
  c=$(code "$BASE$p")
  [ "$c" = "200" ] && ok "GET $p -> 200" || bad "GET $p -> $c (want 200)"
done

# 2. Feed — non-empty, no duplicates, pagination internally consistent
body=$(curl -s -m 45 "$BASE/api/jobs?limit=100")
n=$(printf '%s' "$body" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(len(d.get("jobs",[])))' 2>/dev/null || echo 0)
has_more=$(printf '%s' "$body" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("hasMore"))' 2>/dev/null || echo unknown)
dups=$(printf '%s' "$body" | python3 -c 'import sys,json,collections;d=json.load(sys.stdin);ids=[j.get("id") for j in d.get("jobs",[])];print(sum(1 for _,v in collections.Counter(ids).items() if v>1))' 2>/dev/null || echo 1)
[ "$n" -gt 0 ] && ok "/api/jobs?limit=100 -> $n jobs (non-empty)" || bad "/api/jobs?limit=100 -> empty feed"
[ "$dups" -eq 0 ] && ok "/api/jobs no duplicate ids" || bad "/api/jobs has $dups duplicate ids"
if [ "$EXPECT_JOBS" != "auto" ]; then
  [ "$n" -eq "$EXPECT_JOBS" ] && ok "/api/jobs -> $n jobs (pinned $EXPECT_JOBS)" || bad "/api/jobs -> $n jobs (pinned $EXPECT_JOBS)"
fi
if [ "$has_more" = "True" ]; then
  cursor=$(printf '%s' "$body" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("nextCursor") or "")' 2>/dev/null || echo "")
  if [ -n "$cursor" ]; then
    page2=$(curl -s -m 45 "$BASE/api/jobs?limit=100&cursor=$cursor")
    # Payloads are written to files and passed BY PATH. Passing them as argv
    # overflows ARG_MAX (page 1 is ~1.4 MB); the `|| echo N` fallback then turned
    # a helper crash into a bogus "overlap" finding. A helper error must never
    # be reportable as an application defect.
    printf '%s' "$body"  > /tmp/nexa_p1.json
    printf '%s' "$page2" > /tmp/nexa_p2.json
    if read -r n2 overlap < <(python3 -c "$(printf '%s' '
import json
a=json.load(open("/tmp/nexa_p1.json")); b=json.load(open("/tmp/nexa_p2.json"))
A={j.get("id") for j in a.get("jobs",[])}; B={j.get("id") for j in b.get("jobs",[])}
print(len(B), len(A & B))
')" 2>/dev/null); then
      [ "${n2:-0}" -gt 0 ] && ok "page 2 via cursor -> $n2 jobs" || bad "page 2 via cursor -> $n2 jobs (cursor broken)"
      [ "${overlap:-1}" -eq 0 ] && ok "page 1/page 2 do not overlap" || bad "page 1/page 2 overlap by $overlap ids (paginating over a shifting window)"
    else
      bad "page 2 check could not be evaluated (helper error, NOT a proven defect)"
    fi
  else
    bad "/api/jobs hasMore=true but returned no nextCursor"
  fi
else
  ok "/api/jobs hasMore=false (single page of $n)"
fi

# 3. Job detail render
c=$(code "$BASE/role/$DETAIL_SLUG")
[ "$c" = "200" ] && ok "GET /role/$DETAIL_SLUG -> 200" || bad "GET /role/$DETAIL_SLUG -> $c (want 200; signature of the Reg-F-01 regression)"

# 4. Sitemap index, chunk, and every advertised URL
c=$(code "$BASE/sitemaps.xml")
[ "$c" = "200" ] && ok "GET /sitemaps.xml -> 200" || bad "GET /sitemaps.xml -> $c (want 200)"
curl -s -m 45 "$BASE/sitemaps/jobs/0" > /tmp/nexa_locs.xml
locs=$(grep -o '<loc>[^<]*</loc>' /tmp/nexa_locs.xml | sed 's/<[^>]*>//g')
n_loc=$(printf '%s\n' "$locs" | grep -c '^https\?://')
[ "$n_loc" -gt 0 ] && ok "/sitemaps/jobs/0 -> $n_loc URLs" || bad "/sitemaps/jobs/0 -> empty sitemap"

bad_urls=0; checked=0
while IFS= read -r u; do
  [ -z "$u" ] && continue
  # Rewrite canonical host to the host under test so a preview run probes the preview.
  u_test=$(printf '%s' "$u" | sed -E "s#^https?://[^/]+#$BASE#")
  c=$(code "$u_test"); checked=$((checked+1))
  [ "$c" = "200" ] || { bad_urls=$((bad_urls+1)); printf '      non-200 %s %s\n' "$c" "$u_test"; }
done <<< "$locs"
[ "$bad_urls" -eq 0 ] && ok "all $checked sitemap URLs render 200" || bad "$bad_urls of $checked sitemap URLs are non-200 (indexed-but-broken crawl surface)"

# 5. Sitemap must not advertise a denylisted restricted role
for s in "${DENYLIST_SLUGS[@]}"; do
  if printf '%s\n' "$locs" | grep -q "/role/$s\$"; then
    bad "sitemap advertises denylisted restricted slug $s"
  else
    ok "sitemap excludes denylisted restricted slug $s"
  fi
done

# 6. Negative controls
for s in "${DENYLIST_SLUGS[@]}"; do
  c=$(code "$BASE/role/$s")
  [ "$c" = "404" ] && ok "GET /role/$s -> 404 (restricted, correctly excluded)" || bad "GET /role/$s -> $c (want 404; restricted row is publicly reachable)"
done
for s in "${CHURNED_SLUGS[@]}"; do
  c=$(code "$BASE/role/$s")
  if [ "$c" = "404" ]; then
    ok "GET /role/$s -> 404 (still excluded)"
  else
    info "GET /role/$s -> $c: verdict was overwritten by an abstaining 'unknown' (conf 0)."
    info "  'unknown' is neutral by contract, so this is compliant — but it is verdict churn, review it."
    [ "$ZERO_TOLERANCE" = "1" ] && bad "ZERO_TOLERANCE: churned verdict exposed publicly ($s)"
  fi
done

# 7. SEO status coherence (counts reported, not pinned)
seo=$(curl -s -m 45 "$BASE/api/seo-status")
roles=$(printf '%s' "$seo" | python3 -c 'import sys,json;print(json.load(sys.stdin)["counts"]["roles"])' 2>/dev/null || echo -1)
idx=$(printf '%s' "$seo" | python3 -c 'import sys,json;print(json.load(sys.stdin)["counts"]["rolesIndexable"])' 2>/dev/null || echo -1)
[ "$roles" -gt 0 ] && ok "/api/seo-status roles=$roles (non-zero)" || bad "/api/seo-status roles=$roles (empty corpus)"
[ "$idx" -le "$n_loc" ] && ok "/api/seo-status rolesIndexable=$idx <= sitemap $n_loc" || bad "/api/seo-status rolesIndexable=$idx > sitemap $n_loc (advertising more than it can render)"
info "corpus: feed=$n sitemap=$n_loc seo.roles=$roles seo.rolesIndexable=$idx (drift is expected; counts are daily-growing)"

# 8. Pipeline routes must refuse unauthenticated callers and do no work.
#    The AI processing endpoint is POST-only: a GET must be refused by the
#    framework (405; no Allow header is emitted) and must never reach the handler. Asserting
#    401 here would silently accept a re-introduced `export const GET = POST`.
for p in "/api/ingest/run?tier=1" "/api/pipeline/status"; do
  c=$(code "$BASE$p")
  [ "$c" = "401" ] && ok "GET $p -> 401 (no credential; no work performed)" || bad "GET $p -> $c (want 401)"
done

for p in "/api/ai/process?batch=1" "/api/ai/process?batch=1&chain=true" "/api/ai/process?batch=1&maintenance=true" "/api/ai/process?jobId=27abe1dc-c59a-4c7e-8222-34d5f7d3bef9"; do
  c=$(code_post "$BASE$p")
  [ "$c" = "401" ] && ok "POST $p -> 401 (no credential; no work performed)" || bad "POST $p -> $c (want 401)"
done

# GET must be 405, not 401 and never 200.
c=$(code "$BASE/api/ai/process?batch=1")
[ "$c" = "405" ] && ok "GET /api/ai/process -> 405 (POST-only; handler never runs)" || bad "GET /api/ai/process -> $c (want 405: a GET alias must not exist)"
# MEASURED: neither Vercel nor Next.js emits an `Allow` header on this 405, so the
# status code is the whole contract. Recorded as advisory rather than asserted -
# an earlier revision of this script demanded `Allow: POST`, which the platform
# never sends, and that produced a false FAIL.
allow=$(code_allow "$BASE/api/ai/process?batch=1")
if [ -n "$allow" ]; then
  info "GET /api/ai/process Allow header = $allow"
else
  info "GET /api/ai/process returned no Allow header (expected: Vercel/Next do not set it; 405 is the contract)"
fi

printf '\n=== %d passed, %d failed, %d advisory ===\n' "$pass" "$fail" "$note"
[ "$fail" -eq 0 ] || exit 1
