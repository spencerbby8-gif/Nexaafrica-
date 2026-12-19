/**
 * The buildJobSlug design flaw, pinned by tests.
 *
 * `jobs.slug` is `text not null unique`, but buildJobSlug(title, company, country) is not
 * injective, so the generator cannot honour the constraint its output is written into. The
 * repository's previous mitigation was to catch the 23505 and reject the row (see
 * src/persistence/supabase.ts step 3) — parity with the app, but it silently loses a real job.
 *
 * These tests do two things: they PIN the flaw (so nobody "fixes" buildJobSlug and silently
 * changes every slug in production), and they specify the resolution: a deterministic suffix,
 * applied only where a collision is actually detected, intra-batch or against the database.
 * The real-constraint version of this runs against Postgres in
 * test/integration/staging-pipeline.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  SLUG_FIELD_SEP,
  buildJobSlug,
  buildUniqueJobSlug,
  resolveSlugs,
  slugSuffix,
  slugOwnershipKey,
} from "../../src/ingest/slug";

const job = (over: Partial<{ title: string; company: string; country: string; apply_url: string; source: string; source_id: string }> = {}) => ({
  title: "Staff Engineer",
  company: "Cloudflare",
  country: "Worldwide",
  apply_url: "https://boards.greenhouse.io/cloudflare/jobs/1",
  source: "greenhouse:cloudflare",
  source_id: "1",
  ...over,
});

describe("buildJobSlug — the flaw is documented, not hidden", () => {
  it("P1: same title/company/country, different listings, same slug", () => {
    // The greenhouse incident: `customer-engineering-manager-cloudflare-worldwide`.
    expect(buildJobSlug("Customer Engineering Manager", "Cloudflare", "Worldwide")).toBe(
      buildJobSlug("Customer Engineering Manager", "Cloudflare", "Worldwide"),
    );
  });

  it("P2: it is not injective ACROSS field boundaries", () => {
    // Because each field is '-'-internalised before joining, the join loses the boundaries.
    expect(buildJobSlug("A B", "C", "D")).toBe(buildJobSlug("A", "B C", "D"));
    expect(buildJobSlug("Senior AI", "Commerce", "US")).toBe(buildJobSlug("Senior", "AI Commerce", "US"));
  });

  it("P3: the 80-char per-field cap collides long titles", () => {
    const head = "x".repeat(80);
    expect(buildJobSlug(`${head} first`, "C", "US")).toBe(buildJobSlug(`${head} second`, "C", "US"));
  });

  it("P4: output is unchanged from the version that produced every existing production slug", () => {
    // Anything that changes these values rewrites live URLs and trips the recomputation check
    // in src/ingest/pre-split-validate.ts:124-131. If this test ever fails, that is a migration,
    // not a refactor.
    expect(buildJobSlug("Remote  DevOps (Senior)", "Acme, Inc.", "Nigeria")).toBe(
      "remote-devops-senior-acme-inc-nigeria",
    );
    expect(buildJobSlug("  ", "Acme", "NG")).toBe("acme-ng"); // empty parts dropped, no leading '-'
    expect(buildJobSlug("", "", "")).toBe("");
  });
});

describe("slugSuffix / buildUniqueJobSlug", () => {
  it("is deterministic and independent of call order or database state", () => {
    const a = buildUniqueJobSlug(job({ apply_url: "https://x.invalid/1" }));
    const b = buildUniqueJobSlug(job({ apply_url: "https://x.invalid/1" }));
    expect(a).toBe(b);
    expect(a).toMatch(/-[0-9a-z]{6}$/);
  });

  it("separates two listings that differ only by apply_url", () => {
    const one = buildUniqueJobSlug(job({ apply_url: "https://x.invalid/1" }));
    const two = buildUniqueJobSlug(job({ apply_url: "https://x.invalid/2" }));
    expect(one).not.toBe(two);
    expect(one.split("-").slice(0, -1).join("-")).toBe(two.split("-").slice(0, -1).join("-"));
  });

  it("is order-independent across the readable prefix", () => {
    // P2's ambiguity must not survive into the disambiguator: the separator is a control
    // character slugify can never emit.
    const x = slugSuffix(["A B", "C", "D", "u"]);
    const y = slugSuffix(["A", "B C", "D", "u"]);
    expect(x).not.toBe(y);
    expect(SLUG_FIELD_SEP).toBe("\u001f");
  });

  it("distinguishes the 80-char truncation case P3", () => {
    const head = "x".repeat(80);
    expect(buildUniqueJobSlug(job({ title: `${head} first` }))).not.toBe(
      buildUniqueJobSlug(job({ title: `${head} second` })),
    );
  });

  it("keeps the suffix inside a short budget so slugs stay index-friendly", () => {
    const s = slugSuffix(["a", "b", "c", "d"]);
    expect(s.length).toBe(6);
    expect(/^[0-9a-z]{6}$/.test(s)).toBe(true);
  });
});

describe("resolveSlugs", () => {
  const slugs = (m: Map<number, string>, n: number) => Array.from({ length: n }, (_, i) => m.get(i)!);

  it("leaves a non-colliding batch completely untouched", () => {
    const jobs = [job({ company: "A" }), job({ company: "B" }), job({ company: "C" })];
    expect(slugs(resolveSlugs(jobs), 3)).toEqual(jobs.map((j) => buildJobSlug(j.title, j.company, j.country)));
  });

  it("keeps the first claimant readable and disambiguates the second", () => {
    const jobs = [job(), job({ apply_url: "https://x.invalid/2", source_id: "2" })];
    const out = resolveSlugs(jobs);
    const got = slugs(out, 2);
    expect(got[0]).toBe(buildJobSlug("Staff Engineer", "Cloudflare", "Worldwide"));
    expect(got[1]).toBe(buildUniqueJobSlug(jobs[1]));
    expect(new Set(got).size).toBe(2);
  });

  it("does NOT disambiguate the same row twice: that dedupes on (source, source_id)", () => {
    const jobs = [job(), job()];
    const base = buildJobSlug("Staff Engineer", "Cloudflare", "Worldwide");
    expect(slugs(resolveSlugs(jobs), 2)).toEqual([base, base]);
  });

  it("honours database ownership: a base taken by another (source, source_id) is disambiguated", () => {
    const j = job();
    const base = buildJobSlug(j.title, j.company, j.country);
    const owners = new Map([[base, slugOwnershipKey("greenhouse:cloudflare", "999")]]);
    expect(resolveSlugs([j], owners).get(0)).toBe(buildUniqueJobSlug(j));
  });

  it("leaves a base owned by THIS row alone: a refresh must not churn its URL", () => {
    const j = job();
    const base = buildJobSlug(j.title, j.company, j.country);
    const owners = new Map([[base, slugOwnershipKey(j.source, j.source_id)]]);
    expect(resolveSlugs([j], owners).get(0)).toBe(base);
  });

  it("is idempotent: feeding the resolved output back in changes nothing", () => {
    const jobs = [job(), job({ apply_url: "https://x.invalid/2", source_id: "2" }), job({ apply_url: "https://x.invalid/3", source_id: "3" })];
    const first = slugs(resolveSlugs(jobs), 3);
    const owners = new Map(first.map((slug, i) => [slug, slugOwnershipKey(jobs[i].source, jobs[i].source_id)]));
    expect(slugs(resolveSlugs(jobs, owners), 3)).toEqual(first);
  });

  it("resolves a whole batch of 50 identical-base jobs to 50 distinct slugs", () => {
    const jobs = Array.from({ length: 50 }, (_, i) => job({ source_id: String(i), apply_url: `https://x.invalid/${i}` }));
    const got = slugs(resolveSlugs(jobs), 50);
    expect(new Set(got).size).toBe(50);
    expect(got.every((s) => s.length > 0 && !/--/.test(s) && !/^-|-$/.test(s))).toBe(true);
  });

  it("produces no empty suffix and no double dash even when a field is blank", () => {
    const jobs = [job({ country: "" }), job({ country: "", apply_url: "https://x.invalid/2", source_id: "2" })];
    const got = slugs(resolveSlugs(jobs), 2);
    expect(got[0]).toBe("staff-engineer-cloudflare");
    expect(got[1]).toMatch(/^staff-engineer-cloudflare-[0-9a-z]{6}$/);
  });
});

it("separates identical application URLs observed in independent batches", () => {
  const base = buildJobSlug("Staff Engineer", "Cloudflare", "Worldwide");
  const owners = new Map([[base, "other"]]);
  const first = resolveSlugs([job({ source_id: "one" })], owners).get(0);
  const second = resolveSlugs([job({ source_id: "two" })], owners).get(0);
  expect(first).not.toBe(second);
});
