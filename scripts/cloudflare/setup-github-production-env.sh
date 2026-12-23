#!/usr/bin/env bash
#
# Create the GitHub Actions Environment `production` and populate its secrets
# and variables for the Cloudflare production web Worker.
#
# This script NEVER deploys anything. It only prepares GitHub configuration so
# that a future, explicitly-authorized production deploy has an isolated,
# reviewable credential set that cannot be confused with staging.
#
# Requirements:
#   - gh CLI authenticated with a token that can manage Environments/secrets
#     (fine-grained: Environments read/write + Secrets read/write; or classic
#     `repo` + `workflow`).
#
# Usage:
#   gh auth login                 # or: export GH_TOKEN=…
#   bash scripts/cloudflare/setup-github-production-env.sh
#
# Secret values are read interactively (prompted, never echoed) or from
# environment variables. They are piped to `gh secret set` over stdin and are
# never written to disk or printed.
#
#   PROD_SUPABASE_ANON_KEY       production anon key   (public key, still a secret binding)
#   PROD_SUPABASE_SERVICE_ROLE_KEY  production service_role key  (SECRET)
#   PROD_CRON_SECRET             production CRON_SECRET  (from the existing Vercel prod env / password manager)
#   PROD_INGEST_TOKEN            production INGEST_TOKEN (from the existing Vercel prod env / password manager)
#   PROD_ADMIN_EMAILS            operator allowlist, comma separated
#   PROD_SITE_ORIGIN             the production origin (hostname) decided at cutover
#
# Optional:
#   NEXA_REPO=spencerbby8-gif/Nexaafrica-   (default)
#   PROD_ENV_NAME=production                (default)
#   DRY_RUN=1                               (print the plan, change nothing)
#
set -euo pipefail

REPO="${NEXA_REPO:-spencerbby8-gif/Nexaafrica-}"
ENV_NAME="${PROD_ENV_NAME:-production}"
DRY_RUN="${DRY_RUN:-0}"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v gh >/dev/null 2>&1 || die "gh CLI not found (https://cli.github.com/)"
gh auth status >/dev/null 2>&1 || die "gh is not authenticated — run 'gh auth login' or export GH_TOKEN"

# --- prompt for a secret without echo; prefer an existing env var -----------
prompt_secret() { # varname prompt
  local name="$1" prompt="$2" val
  val="${!name:-}"
  if [ -z "$val" ]; then
    read -r -s -p "$prompt: " val
    printf '\n' >&2
  fi
  [ -n "$val" ] || die "$name is empty"
  printf '%s' "$val"
}
prompt_value() {
  local name="$1" prompt="$2" val
  val="${!name:-}"
  if [ -z "$val" ]; then
    read -r -p "$prompt: " val
  fi
  [ -n "$val" ] || die "$name is empty"
  printf '%s' "$val"
}

say "GitHub repository : $REPO"
say "Environment       : $ENV_NAME"
say "Mode              : $([ "$DRY_RUN" = 1 ] && echo 'DRY RUN (no changes)' || echo 'apply')"
say ""

# --- 1. the Environment itself (settings only for now) ----------------------
if [ "$DRY_RUN" = 1 ]; then
  say "[plan] create/update Environment '$ENV_NAME' (deployment branch policy: recovery/** only)"
else
  # Allow only the recovery branch to use the environment until cutover is
  # complete and the deployment branch is switched — keeps production secrets
  # unreachable from arbitrary branches.
  gh api --method PUT "repos/$REPO/environments/$ENV_NAME" \
    -H "Accept: application/vnd.github+json" \
    -f "deployment_branch_policy[custom_branch_policies]=true" >/dev/null || {
      say "note: could not set deployment branch policy on '$ENV_NAME' (needs the 'Environments' permission); continuing"
      gh api --method PUT "repos/$REPO/environments/$ENV_NAME" \
        -H "Accept: application/vnd.github+json" >/dev/null
    }
  gh api --method POST "repos/$REPO/environments/$ENV_NAME/deployment-branch-policies" \
    -H "Accept: application/vnd.github+json" \
    -f "name=recovery/nexa-integrated-ea790d0" -f "type=branch" >/dev/null 2>&1 || true
  say "Environment '$ENV_NAME' ready (no required reviewers yet — add them in Settings → Environments)."
fi
say ""

# --- 2. secrets -------------------------------------------------------------
say "These are the production credentials. They are NOT the staging ones."
say ""

ANON="$(prompt_secret PROD_SUPABASE_ANON_KEY 'Production Supabase anon key (project ydjnobnddcevbwytdvyw)')"
SERVICE="$(prompt_secret PROD_SUPABASE_SERVICE_ROLE_KEY 'Production Supabase service_role key')"
CRON="$(prompt_secret PROD_CRON_SECRET 'Production CRON_SECRET (existing production value)')"
INGEST="$(prompt_secret PROD_INGEST_TOKEN 'Production INGEST_TOKEN (existing production value)')"
ADMINS="$(prompt_value PROD_ADMIN_EMAILS 'Operator allowlist (comma-separated emails)')"

# Refuse staging values in the production environment.
if printf '%s' "$ANON" | grep -q 'kvqldixbjdtrdfsxbdgz'; then
  die "the supplied anon key belongs to the STAGING project (kvqldixbjdtrdfsxbdgz) — production must never reuse staging credentials"
fi
if printf '%s' "$ANON" | grep -q 'kvqldixbjdtrdfsxbdgz\|sb_secret_'; then
  die "invalid production anon key (staging ref or opaque secret key)"
fi
if ! printf '%s' "$ANON" | grep -q 'ydjnobnddcevbwytdvyw'; then
  say "warning: the anon key does not visibly reference the production ref ydjnobnddcevbwytdvyw — verify before continuing"
fi

set_secret() { # name value
  if [ "$DRY_RUN" = 1 ]; then
    say "[plan] set Environment secret $1 (value hidden, ${#2} chars)"
  else
    printf '%s' "$2" | gh secret set "$1" --env "$ENV_NAME" --repo "$REPO" >/dev/null
    say "  set secret $1"
  fi
}
set_secret PROD_SUPABASE_ANON_KEY          "$ANON"
set_secret PROD_SUPABASE_SERVICE_ROLE_KEY  "$SERVICE"
set_secret PROD_CRON_SECRET                "$CRON"
set_secret PROD_INGEST_TOKEN               "$INGEST"
set_secret PROD_ADMIN_EMAILS               "$ADMINS"

# The Cloudflare API token already exists as a repository secret; copy it into
# the Environment so production deploys only read Environment-scoped secrets.
if [ "$DRY_RUN" = 1 ]; then
  say "[plan] copy repository secret CLOUDFLARE_API_TOKEN → Environment secret (same token; no value printed)"
  say "[plan] copy repository secret CLOUDFLARE_ACCOUNT_ID → Environment secret"
else
  # GitHub does not allow reading secret values back, so the token must be
  # provided again (it is the same account-scoped token already in use).
  CF_TOKEN="$(prompt_secret CLOUDFLARE_API_TOKEN 'Cloudflare API token (Workers Scripts:Edit, R2:Edit) — same token as the repository secret')"
  CF_ACC="$(prompt_value CLOUDFLARE_ACCOUNT_ID 'Cloudflare account id (8e44f6301bfbbddd4070922ded95239b)')"
  set_secret CLOUDFLARE_API_TOKEN   "$CF_TOKEN"
  set_secret CLOUDFLARE_ACCOUNT_ID  "$CF_ACC"
fi
say ""

# --- 3. variables (non-secret) ---------------------------------------------
say "Environment variables (non-secret, visible in the UI):"
if [ "$DRY_RUN" = 1 ]; then
  say "[plan] set Environment variables: PROD_SITE_ORIGIN, PROD_SUPABASE_URL, PROD_SUPABASE_REF, PROD_DEPLOYMENT_ENV"
else
  ORIGIN="$(prompt_value PROD_SITE_ORIGIN 'Production origin (the hostname decided at cutover, e.g. https://nexa.africa)')"
  gh variable set PROD_SITE_ORIGIN    --env "$ENV_NAME" --repo "$REPO" --body "$ORIGIN" >/dev/null
  gh variable set PROD_SUPABASE_URL   --env "$ENV_NAME" --repo "$REPO" --body 'https://ydjnobnddcevbwytdvyw.supabase.co' >/dev/null
  gh variable set PROD_SUPABASE_REF   --env "$ENV_NAME" --repo "$REPO" --body 'ydjnobnddcevbwytdvyw' >/dev/null
  gh variable set PROD_DEPLOYMENT_ENV --env "$ENV_NAME" --repo "$REPO" --body 'production' >/dev/null
  say "  set variables PROD_SITE_ORIGIN, PROD_SUPABASE_URL, PROD_SUPABASE_REF, PROD_DEPLOYMENT_ENV"
fi
say ""

# --- 4. show the names only -------------------------------------------------
if [ "$DRY_RUN" != 1 ]; then
  say "Environment '$ENV_NAME' secret names:"
  gh api "repos/$REPO/environments/$ENV_NAME/secrets" --jq '.secrets[].name' | sed 's/^/  - /'
  say "Environment '$ENV_NAME' variable names:"
  gh api "repos/$REPO/environments/$ENV_NAME/variables" --jq '.variables[].name' | sed 's/^/  - /'
fi
say ""
say "Done. No Worker was created or deployed. Production deploy still requires"
say "explicit authorization (see docs/cloudflare/cutover.md)."
