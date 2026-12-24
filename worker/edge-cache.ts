/**
 * NEXA edge response cache — policy, keys and freshness.
 *
 * WHY THIS EXISTS
 * ---------------
 * The production Worker runs on a Cloudflare account whose CPU budget is tiny
 * (~10 ms of CPU per invocation on the Free plan). A Next.js/vinext render of
 * the job feed or a job page costs ~60–300 ms of CPU, so the platform kills the
 * request with error 1102 (`exceededCpu`) whenever the budget is tight.
 *
 * The fix is not to make the render cheaper; it is to stop rendering on almost
 * every request. Public, anonymous pages are identical for everybody, so they
 * can be served from a cache that costs ~1 ms of CPU:
 *
 *   L0  isolate memory  (cheapest, dies with the isolate)
 *   L1  R2 `CACHE_BODIES` object body + customMetadata (durable, account-wide)
 *
 * IMPORTANT LIMITS, STATED HONESTLY
 * ---------------------------------
 * A response cache does **not** remove the Worker's invocation quota: every
 * request still invokes the Worker, which is what reads the cache. What it
 * removes is the *CPU* cost of rendering. It also cannot cache anything
 * personalised — see `isCacheableRequest` below.
 *
 * INVARIANTS
 * ----------
 * 1. Only anonymous, cookie-free GETs for allowlisted public paths are eligible.
 *    Authenticated traffic is never read from, and never written to, the cache.
 * 2. Never store a response that carries `Set-Cookie`.
 * 3. A stale entry is served immediately and refreshed in the background, one
 *    refresh per key at a time (`singleFlight`) — so a cold or expired key
 *    cannot turn into a regeneration storm.
 * 4. `generation` is bumped only by a *successful* weekly ingestion, so a failed
 *    refresh keeps the last known-good snapshot.
 *
 * This module is pure: no Cloudflare APIs, no globals that touch storage. The
 * Worker entry injects the store, which keeps the logic unit-testable.
 */

export type RouteClass =
  | "home"
  | "jobs"
  | "role"
  | "companies"
  | "company"
  | "sitemap"
  | "marketing"
  | "api-jobs"
  | "auth";

export interface Rule {
  cls: RouteClass;
  /** How long an entry is served without a refresh. */
  freshMs: number;
  /** How long after that an entry may still be served while refreshing. */
  staleMs: number;
  /** Query parameters that take part in the cache key. `null` = none allowed. */
  params: readonly string[] | null;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Per-route policy. TTLs are deliberately short for the job feed (new roles are
 * the product) and long for pages that only change when we deploy or when the
 * weekly ingestion publishes a new generation.
 */
export const RULES: ReadonlyArray<{ test: (path: string) => boolean; rule: Rule }> = [
  { test: (p) => p === "/" || p === "", rule: { cls: "home", freshMs: 5 * MIN, staleMs: 24 * HOUR, params: null } },
  {
    test: (p) => p === "/jobs",
    rule: {
      cls: "jobs",
      freshMs: 2 * MIN,
      staleMs: 6 * HOUR,
      // Exactly the parameters lib/jobs/filters.ts understands. Anything else
      // (utm_*, fbclid, random bot strings) is dropped from the key, so it
      // cannot create unbounded cache entries.
      params: [
        "q", "category", "location", "country", "remote", "eligibility", "level",
        "fresh", "verified", "restricted", "usd", "sort", "page", "limit",
      ],
    },
  },
  { test: (p) => /^\/role\/[^/]+$/.test(p), rule: { cls: "role", freshMs: 10 * MIN, staleMs: 48 * HOUR, params: null } },
  { test: (p) => p === "/companies", rule: { cls: "companies", freshMs: 10 * MIN, staleMs: 24 * HOUR, params: ["q"] } },
  { test: (p) => /^\/companies\/[^/]+$/.test(p), rule: { cls: "company", freshMs: 30 * MIN, staleMs: 48 * HOUR, params: null } },
  { test: (p) => p === "/sitemaps.xml" || p === "/sitemaps/core" || /^\/sitemaps\/jobs\/\d+$/.test(p), rule: { cls: "sitemap", freshMs: 30 * MIN, staleMs: 7 * 24 * HOUR, params: null } },
  {
    test: (p) =>
      ["/how-it-works", "/about", "/privacy", "/terms", "/contact", "/trust-and-safety", "/guides", "/research"].includes(p) ||
      p.startsWith("/guides/") || p.startsWith("/remote-jobs"),
    rule: { cls: "marketing", freshMs: 60 * MIN, staleMs: 7 * 24 * HOUR, params: null },
  },
  {
    // Anonymous sign-in / sign-up / password shells. They hold no personal data
    // and are identical for every visitor, but they were excluded from the cache,
    // so every anonymous visit paid a full render — on the Workers Free plan that
    // is what intermittently exceeded the CPU budget and answered 503 (error
    // 1102), making the sign-in page unreachable for most visitors. The request
    // gate below still refuses to read or write these entries for any request
    // carrying an auth cookie, so a signed-in visitor always gets a live render.
    test: (p) =>
      ["/sign-in", "/sign-up", "/forgot-password", "/reset-password"].includes(p),
    rule: { cls: "auth", freshMs: 5 * MIN, staleMs: HOUR, params: ["next"] },
  },
  {
    test: (p) => p === "/api/jobs",
    rule: {
      cls: "api-jobs",
      freshMs: 60_000,
      staleMs: 10 * MIN,
      params: [
        "q", "category", "location", "country", "remote", "eligibility", "level",
        "fresh", "verified", "restricted", "usd", "sort", "page", "limit", "cursor",
      ],
    },
  },
];

/**
 * Paths that must never be cached. `/api/jobs` is the single API exception and is
 * matched explicitly before this list is consulted.
 */
const NEVER = [
  /^\/api(\/|$)/,
  /^\/auth(\/|$)/,
  /^\/admin(\/|$)/,
  /^\/settings(\/|$)/,
  /^\/profile(\/|$)/,
  /^\/onboarding(\/|$)/,
  /^\/saved(\/|$)/,
  /^\/workspace(\/|$)/,
  /^\/p\//,
];

/**
 * Supabase's SSR auth cookies (`sb-<ref>-auth-token`, chunked variants, and the
 * legacy `sb:token` form). Any of these means the request may be answered with
 * personal data, so it is never cacheable — read or write.
 */
const AUTH_COOKIE = /(^|;\s*)(sb[-_:]|__Host-sb|__Secure-sb|base64-)/i;

export const MAX_KEYED_PARAMS = 6;
export const MAX_PARAM_VALUE = 64;

export interface Plan {
  key: string;
  cls: RouteClass;
  freshMs: number;
  staleMs: number;
  url: string;
}

export function classify(pathname: string): Rule | null {
  if (pathname === "/api/jobs") return matchRule(pathname);
  for (const never of NEVER) if (never.test(pathname)) return null;
  return matchRule(pathname);
}

function matchRule(pathname: string): Rule | null {
  for (const { test, rule } of RULES) if (test(pathname)) return rule;
  return null;
}

/**
 * Build the canonical query string for a request: only allowlisted parameters,
 * sorted, with unusable values rejected outright (null = do not cache at all).
 *
 * Rejecting rather than silently caching keeps a crawl of `?q=<random>` from
 * filling R2 with one-off entries: such requests simply render as before.
 */
export function canonicalQuery(url: URL, rule: Rule): string | null {
  if (rule.params === null) return "";
  const parts: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams) {
    if (!rule.params.includes(name)) continue;
    if (value.length > MAX_PARAM_VALUE) return null;
    // `next` on the auth shells is attacker-supplied. Only cache a value that
    // looks like an in-app path, so a crawl of `?next=<junk>` cannot mint one
    // cache entry per request; anything else simply renders live.
    if (rule.cls === "auth" && name === "next" && !/^\/[A-Za-z0-9_/?=&.-]{0,48}$/.test(value)) return null;
    parts.push([name, value]);
  }
  if (parts.length > MAX_KEYED_PARAMS) return null;
  parts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return parts.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Decide whether this request may be served from / stored into the public
 * cache. Returns null for anything authenticated, personalised, non-GET,
 * RSC-fragment, or outside the allowlist.
 */
export function planRequest(req: Request, buildId: string): Plan | null {
  if (req.method !== "GET") return null;
  if (req.headers.get("authorization")) return null;

  const cookie = req.headers.get("cookie");
  if (cookie && AUTH_COOKIE.test(cookie)) return null;

  // Next.js client navigations fetch an RSC payload (different body for the same
  // URL) — never mix those with the HTML document in one cache entry.
  if (req.headers.get("rsc") || req.headers.get("next-router-state-tree")) return null;

  const url = new URL(req.url);
  if (url.searchParams.has("_rsc")) return null;

  const rule = classify(url.pathname);
  if (!rule) return null;

  const query = canonicalQuery(url, rule);
  if (query === null) return null;

  const key = `edge/v1/${buildId}/${rule.cls}${url.pathname}${query ? `?${query}` : ""}`;
  return { key, cls: rule.cls, freshMs: rule.freshMs, staleMs: rule.staleMs, url: url.toString() };
}

export interface Entry {
  body: string;
  status: number;
  contentType: string;
  /** Response headers worth replaying (CSP, link preloads, …). */
  headers: Record<string, string>;
  /** Epoch ms when the entry was rendered. */
  storedAt: number;
  /** Publication generation this entry was rendered for. */
  generation: number;
  url: string;
}

/** Content types worth caching; everything else (streams, images) passes through. */
export function isStorableContentType(ct: string | null): boolean {
  if (!ct) return false;
  const base = ct.split(";")[0].trim().toLowerCase();
  return base === "text/html" || base === "application/json" || base === "application/xml" || base === "text/xml";
}

export const MAX_ENTRY_BYTES = 512 * 1024;

/**
 * Whether a rendered response may be stored. `Set-Cookie` disqualifies it: the
 * response carries per-user state even if the request looked anonymous (e.g. a
 * session refresh), and replaying it to the next visitor would leak it.
 */
export function isStorable(res: Response, bodyLength: number): boolean {
  if (res.status !== 200) return false;
  if (res.headers.has("set-cookie")) return false;
  if (!isStorableContentType(res.headers.get("content-type"))) return false;
  if (bodyLength > MAX_ENTRY_BYTES) return false;
  return true;
}

export function isFresh(entry: Entry, plan: Plan, generation: number, now = Date.now()): boolean {
  return entry.generation === generation && now - entry.storedAt < plan.freshMs;
}

/** Stale entries are still served (immediately) while a refresh runs. */
export function isServable(entry: Entry, plan: Plan, now = Date.now()): boolean {
  const age = now - entry.storedAt;
  return age >= 0 && age < plan.freshMs + plan.staleMs;
}

/**
 * Serve a stored entry. `HIT` is only reported when it is genuinely fresh for
 * the current generation; a stale entry reports `STALE` so the header tells the
 * truth about what the client received.
 */
export function toResponse(entry: Entry, state: CacheState): Response {
  const headers = new Headers(entry.headers ?? {});
  headers.set("content-type", entry.contentType);
  // The Worker decides freshness; the browser must not cache on its own, or a
  // user could keep an old snapshot past a generation bump.
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  headers.delete("content-length"); // recomputed for the body we return
  headers.set("x-nexa-cache", state.toLowerCase());
  headers.set("x-nexa-cache-age", String(Math.max(0, Math.round((Date.now() - entry.storedAt) / 1000))));
  return new Response(entry.body, { status: entry.status, headers });
}

export type CacheState = "HIT" | "STALE" | "MISS";

/**
 * Headers that must not be replayed from a stored entry: per-connection framing,
 * per-user state, and the encoding the stored body is no longer in (we store the
 * decoded bytes from `Response.text()`).
 */
export const DROPPED_HEADERS = [
  "set-cookie", "content-length", "content-encoding", "transfer-encoding",
  "connection", "keep-alive", "cache-control", "cdn-cache-control",
  "cloudflare-cdn-cache-control", "age", "x-nexa-cache", "x-nexa-cache-age",
];

/**
 * R2 object custom metadata is capped at 2 KB in total, so the replayable header
 * set is packed into a single JSON string with a hard byte budget. Headers that
 * do not fit are dropped rather than truncated mid-value (a half a CSP is worse
 * than none).
 */
export const MAX_METADATA_HEADERS_BYTES = 1500;

export function packHeaders(headers: Record<string, string>): string {
  const kept: Record<string, string> = {};
  let used = 0;
  for (const [name, value] of Object.entries(headers)) {
    const size = name.length + value.length + 6;
    if (used + size > MAX_METADATA_HEADERS_BYTES) continue;
    kept[name] = value;
    used += size;
  }
  return JSON.stringify(kept);
}

export function unpackHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[name] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function replayableHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    if (DROPPED_HEADERS.includes(name.toLowerCase())) return;
    if (value.length > 1024) return; // keep the metadata blob small
    out[name] = value;
  });
  return out;
}

/**
 * A tiny LRU for the isolate. Bounded on purpose: an unbounded in-memory cache
 * in a Worker is a memory-limit OOM waiting to happen.
 */
export class MemoryCache {
  private map = new Map<string, Entry>();
  private bytes = 0;
  constructor(private maxEntries = 120, private maxBytes = 6 * 1024 * 1024) {}

  get(key: string): Entry | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    // refresh recency
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, entry: Entry): void {
    const size = entry.body.length;
    if (size > this.maxBytes) return;
    const existing = this.map.get(key);
    if (existing) {
      this.bytes -= existing.body.length;
      this.map.delete(key);
    }
    this.map.set(key, entry);
    this.bytes += size;
    while ((this.map.size > this.maxEntries || this.bytes > this.maxBytes) && this.map.size > 1) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      const victim = this.map.get(oldest.value);
      this.map.delete(oldest.value);
      if (victim) this.bytes -= victim.body.length;
    }
  }

  delete(key: string): void {
    const hit = this.map.get(key);
    if (!hit) return;
    this.bytes -= hit.body.length;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * Collapse concurrent work for the same key into one call. Without this a burst
 * of N requests for a cold key renders N times — precisely the regeneration
 * storm that blows the CPU budget.
 */
const inflight = new Map<string, Promise<unknown>>();

export function singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p = fn().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** Test seam: forget all in-flight work. */
export function resetSingleFlight(): void {
  inflight.clear();
}
