/**
 * Fail-closed persistence authorisation.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Before this existed, the enable test was three lines in sink.ts:
 *
 *     if (!onFlag(env.PERSIST_TO_SUPABASE)) return disabled(…);
 *     if (!url || !key)                     return disabled(…);
 *
 * i.e. persistence switched on the moment somebody set a text var AND a service-role secret
 * happened to be bound. That is the opposite of fail-closed, and it is not hypothetical:
 * on 2026-12-16 the deployed `nexa-background-engine-staging` Worker reported
 * `PERSIST_TO_SUPABASE = "on"` while the repository's `[env.staging]` says `"off"`, because
 * a manual deploy carried `--var PERSIST_TO_SUPABASE:on`. Wrangler bakes CLI vars into the
 * uploaded version's bindings permanently, so the override outlived the command that set it,
 * and the only thing that stopped it writing to a database was that no hosted database was
 * reachable from the edge (error 1016, persisted 0). A configuration that depends on the
 * network being broken is not a control.
 *
 * So the flag is no longer sufficient on its own. Enabling writes now requires ALL of:
 *
 *   1. PERSIST_TO_SUPABASE explicitly on            (text var)
 *   2. a resolvable project/host identity            (from SUPABASE_URL)
 *   3. an explicit ALLOWED_SUPABASE_PROJECT_REFS list that CONTAINS that identity
 *   4. the identity is not a forbidden (production) ref, unless ENVIRONMENT=production
 *   5. SUPABASE_SERVICE_ROLE_KEY bound               (still required — but never sufficient)
 *
 * Rule 3 is the one that matters operationally: with the allowlist unset — which is the
 * repository default — persistence is OFF no matter what else is bound. You cannot turn
 * staging writes on by accident, by a leftover `--var`, or by pasting a production URL into
 * a staging secret.
 *
 * NOTHING IN HERE LOGS OR RETURNS A SECRET. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are
 * `secret_text` bindings on the deployed Worker, so even their hostnames are treated as
 * secret material. Diagnostics carry a one-way fingerprint instead (see fingerprint()).
 */

/**
 * The live production Supabase project, hard-rejected outside ENVIRONMENT=production.
 *
 * This is NOT a secret: it is the hostname of a Supabase project, visible to any browser that
 * loads the app, and it appears in the repository's own documentation and in the Supabase
 * connector's project list. It is written here as a literal because a denylist that has to be
 * configured correctly to work is a denylist that will be misconfigured.
 */
export const PRODUCTION_SUPABASE_PROJECT_REF = "ydjnobnddcevbwytdvyw";

/** Extra refs treated as forbidden, beyond the built-in production one. */
export const FORBIDDEN_REFS_ENV = "NEXA_FORBIDDEN_SUPABASE_PROJECT_REFS";
/** The explicit allowlist. Absent/empty means nothing may be written to. */
export const ALLOWED_REFS_ENV = "ALLOWED_SUPABASE_PROJECT_REFS";

export interface GuardEnv {
  ENVIRONMENT?: string;
  PERSIST_TO_SUPABASE?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  ALLOWED_SUPABASE_PROJECT_REFS?: string;
  NEXA_FORBIDDEN_SUPABASE_PROJECT_REFS?: string;
}

/** Machine-readable. These strings go to logs and into run records; they never carry values. */
export type GuardReason =
  | "enabled"
  | "flag_off"
  | "url_unbound"
  | "url_unparseable"
  | "host_unidentifiable"
  | "forbidden_ref"
  | "allowlist_unset"
  | "allowlist_denied"
  | "service_key_unbound";

export interface GuardDecision {
  enabled: boolean;
  reason: GuardReason;
  /** Human-readable, safe: no URL, no key, no ref value unless it is non-secret by construction. */
  detail: string;
  /** FNV-1a fingerprint of the host identity — correlation only, never reversible-by-lookup. */
  hostFingerprint: string;
  /** Coarse classification, no values: "supabase" | "origin" | "none". */
  hostKind: "supabase" | "origin" | "none";
}

const off = (reason: GuardReason, detail: string, hostFingerprint = "", hostKind: GuardDecision["hostKind"] = "none"): GuardDecision => ({
  enabled: false,
  reason,
  detail,
  hostFingerprint,
  hostKind,
});

/**
 * Deterministic 32-bit FNV-1a, hex. Deliberately NOT crypto: the fingerprint exists so that
 * "which database did this run refuse to talk to?" can be answered across log lines without
 * ever writing the value itself into a log. Brute-forcing a Supabase ref from 8 hex chars is
 * trivial, so this must never be treated as concealment of a secret — it is a redaction that
 * keeps correlation possible, nothing more.
 */
export function fingerprint(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Identity of the target database, or null when it cannot be established.
 *
 * A `https://<ref>.supabase.co` / `.supabase.global` URL yields the project ref, which is what
 * an operator puts in an allowlist. Anything else yields `host:port`, so a self-hosted or
 * tunnelled PostgREST can still be allowlisted explicitly — but it can never be enabled by
 * default, because `host:port` will not be in a list nobody wrote.
 */
export function hostIdentity(rawUrl: string): { kind: GuardDecision["hostKind"]; id: string } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const m = /^([a-z0-9][a-z0-9-]*)\.supabase\.(co|global)$/i.exec(u.hostname);
  if (m) return { kind: "supabase", id: m[1].toLowerCase() };
  if (!u.hostname) return null;
  const port = u.port ? `:${u.port}` : u.protocol === "https:" ? ":443" : u.protocol === "http:" ? ":80" : "";
  return { kind: "origin", id: `${u.hostname.toLowerCase()}${port}` };
}

function parseList(v: string | undefined): string[] {
  return (v ?? "")
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

function truthy(v: string | undefined): boolean {
  const s = (v ?? "").trim().toLowerCase();
  return s === "on" || s === "1" || s === "true" || s === "yes";
}

/**
 * The whole decision, in order. Pure, synchronous, no I/O — every branch is unit-tested in
 * test/unit/persistence-guard.test.ts.
 */
export function decidePersistence(env: GuardEnv): GuardDecision {
  // 1. Explicit opt-in remains necessary. Absent means off, as it does in wrangler.toml.
  if (!truthy(env.PERSIST_TO_SUPABASE)) return off("flag_off", "PERSIST_TO_SUPABASE is not on");

  const url = (env.SUPABASE_URL ?? "").trim();
  if (!url) return off("url_unbound", "SUPABASE_URL is not bound");

  const host = hostIdentity(url);
  if (!host) return off("url_unparseable", "SUPABASE_URL is not a parseable absolute URL");

  const fp = fingerprint(host.id);

  // 4. Denylist BEFORE allowlist: an operator who lists the production ref by mistake in a
  //    staging environment must still be refused. Forbidden refs never become writable by
  //    being allowlisted; that ordering is the point.
  const forbidden = new Set<string>([
    ...parseList(env.NEXA_FORBIDDEN_SUPABASE_PROJECT_REFS),
    // The built-in production ref is enforced outside production only. Naming it explicitly
    // in ENVIRONMENT=production is how production opts in.
    ...(isProduction(env) ? [] : [PRODUCTION_SUPABASE_PROJECT_REF]),
  ]);
  if (forbidden.has(host.id)) {
    return off("forbidden_ref", `refusing to write to a forbidden project (${host.kind}) outside production`, fp, host.kind);
  }

  // 3. Explicit allowlist required. An unset list denies, it does not "allow everything".
  const allowed = parseList(env.ALLOWED_SUPABASE_PROJECT_REFS);
  if (allowed.length === 0) {
    return off("allowlist_unset", `${ALLOWED_REFS_ENV} is empty, so no database is writable`, fp, host.kind);
  }
  if (!allowed.includes(host.id)) {
    return off("allowlist_denied", `${ALLOWED_REFS_ENV} does not contain this ${host.kind}`, fp, host.kind);
  }

  // 5. The service-role key is still required to write — but note it is checked LAST, so its
  //    mere presence can never be what enabled persistence.
  if (!(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()) {
    return off("service_key_unbound", "SUPABASE_SERVICE_ROLE_KEY is not bound", fp, host.kind);
  }

  return { enabled: true, reason: "enabled", detail: "allowlisted", hostFingerprint: fp, hostKind: host.kind };
}

export function isProduction(env: Pick<GuardEnv, "ENVIRONMENT">): boolean {
  return (env.ENVIRONMENT ?? "").trim().toLowerCase() === "production";
}
