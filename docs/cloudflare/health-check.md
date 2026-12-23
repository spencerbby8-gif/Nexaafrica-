# Health check matrix — NEXA web on Cloudflare Workers

Run against the target base URL (staging today, production after cutover).
`BASE` = `https://nexa-web-staging.coldtruthstechnologies.workers.dev` for
staging. Use `curl -s -o /dev/null -w '%{http_code}'` per path.

> Note: a freshly deployed Worker version can return a transient 17-byte
> `404 Not Found` for a few seconds while the new version propagates to the
> edge. Retry the first probe for up to ~60 s before treating it as a failure
> (the CI workflow does this).

## Public pages — expect 200

| Path | What it exercises |
| --- | --- |
| `/` | homepage — job discovery, RSC render |
| `/jobs` | job listing with `searchParams` |
| `/jobs/<category>/<country>` | category/country filtered feed (ISR 120 s) |
| `/remote-jobs/nigeria` (and other countries) | country landing pages (ISR 120 s) |
| `/remote-jobs/search/<intent>` | intent search pages (ISR 600 s) |
| `/companies` | company index (ISR 600 s) |
| `/companies/mercor` | company detail page |
| `/guides` | guides index |
| `/guides/how-africans-get-remote-jobs` | guide detail |
| `/role/<slug>` | role landing page |
| `/how-it-works` | marketing page |
| `/privacy`, `/terms` | legal pages |
| `/sign-in` | auth entry (Supabase SSR client renders) |
| `/sitemaps.xml`, `/sitemaps/core`, `/sitemaps/jobs/<chunk>` | sitemap route handlers |

## Auth-gated pages — expect 307 → `/sign-in`

| Path | Meaning |
| --- | --- |
| `/admin/ai` | admin-only; unauthenticated redirect proves middleware/proxy works |
| `/saved` | applicant saved jobs |
| `/onboarding` | applicant onboarding |

## API / route handlers — expect 200

| Path | Notes |
| --- | --- |
| `/api/jobs` | job feed JSON from Supabase |
| `/api/ingest/status` | **requires** `Authorization: Bearer <INGEST_TOKEN>`; returns real counts when the staging token is supplied (check it separately, never in public CI logs) |
| `/api/seo-status` | revalidate 300 |

## SEO / crawler — expect 200 + correct body

| Path | Check |
| --- | --- |
| `/robots.txt` | staging = `User-Agent: *` / `Disallow: /`; production must allow crawling |
| `/sitemaps.xml` | XML, absolute URLs on the configured origin |
| canonical + OG tags | `<link rel="canonical">` and og:url use the deployed origin |

## 404 handling — expect 404

| Path | Meaning |
| --- | --- |
| `/nonexistent-xyz` | unknown top-level route → app 404 |
| `/companies/definitely-not-a-company-xyz` | unknown dynamic segment → app 404 |

## Response headers to expect

- HTML pages: `x-vinext-cache: BYPASS` (expected — every page reads Supabase
  auth cookies, making the render personalized/dynamic, exactly as on Next.js;
  nothing is being cached into the R2 response store).
- Sitemap route handlers: `cache-control: public, s-maxage=300, max-age=0, must-revalidate`.
- Static assets under `/_next/static/*` and `assets/*`: 200 with long-lived cache.

## Full one-liner sweep

```bash
BASE=https://nexa-web-staging.coldtruthstechnologies.workers.dev
for p in /robots.txt / /jobs /api/jobs /companies /guides /how-it-works \
         /sign-in /sitemaps.xml /sitemaps/core /remote-jobs/nigeria \
         /privacy /terms /admin/ai /saved /nonexistent-xyz; do
  printf '%-26s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' -m 45 "$BASE$p")"
done
```
