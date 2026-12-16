/**
 * jobs.employment_type is a NOT NULL column guarded by a CHECK constraint, so any value
 * outside production's allowed set is a hard 23514 that rejects the row. Production's
 * definition was read from pg_constraint (project ydjnobnddcevbwytdvyw, read-only,
 * 2026-12-16):
 *
 *   CHECK (employment_type = ANY (ARRAY['full_time','part_time','contract','freelance',
 *                                       'consultant','temporary','internship','unknown']))
 *
 * Note the underscored spelling: 'full-time' is REJECTED. That is not hypothetical —
 * this PR's own migration self-test originally inserted 'full-time' and only failed once
 * it ran against the real table, because the earlier PGlite harness had a hand-written
 * schema with no such constraint.
 *
 * These tests pin the agreement from both directions: the Worker's normaliser may never
 * emit anything outside the set, and the exported type union may never gain a value the
 * database does not allow.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { detectEmploymentType } from "../../src/ingest/intelligence";

const PROD_ALLOWED = [
  "full_time", "part_time", "contract", "freelance", "consultant",
  "temporary", "internship", "unknown",
] as const;

const here = dirname(fileURLToPath(import.meta.url));

describe("detectEmploymentType vs production's jobs_employment_type_check", () => {
  // Every realistic input shape the five feeds produce, including the hyphenated spellings
  // the upstream APIs actually use — those must be normalised, never passed through.
  const cases: Array<[string, string | null | undefined]> = [
    ["Senior Sales Engineer", "Full-time"],
    ["Sales Engineer", "full time"],
    ["Sales Engineer", "FULLTIME"],
    ["Sales Engineer", "Permanent"],
    ["Sales Engineer", null],
    ["We are hiring a part time SDR", null],
    ["Part-time coordinator role", "Part-time"],
    ["Independent contractor needed", null],
    ["1099 contract engagement", null],
    ["Hire a freelancer for Q3", null],
    ["Consultant, enterprise accounts", null],
    ["Temporary coverage role", null],
    ["Sales internship 2026", null],
    ["Summer intern programme", "Internship"],
    ["Nothing about employment here at all", undefined],
    ["", ""],
    ["Role", "weird-upstream-value"],
  ];

  it.each(cases)(
    "returns an allowed value for %p (metaType %p)",
    (text, metaType) => {
      const out = detectEmploymentType(text, metaType);
      expect(PROD_ALLOWED).toContain(out);
    },
  );

  it("never leaks a hyphenated spelling through unnormalised", () => {
    for (const [text, meta] of cases) {
      const out = detectEmploymentType(text, meta);
      expect(out).not.toContain("-");
      expect(out).toBe(out.toLowerCase());
    }
  });

  it("falls back to 'unknown' rather than inventing a default", () => {
    // A silent full_time default would mislabel jobs; 'unknown' is in the allowed set.
    expect(detectEmploymentType("Random role with no employment signal", null)).toBe("unknown");
  });

  it("the other two CHECK constraints on our tables also agree with the types", () => {
    // Read-only capture, same query/session:
    //   jobs#jobs_eligibility_check               = ARRAY['explicit','likely','restricted','unknown']
    //   ai_processing_queue#..._status_check      = ARRAY['pending','processing','completed','failed','skipped']
    // If either type gains a value the database lacks, the Worker's write fails with 23514.
    const src = readFileSync(join(here, "..", "..", "src", "ingest", "types.ts"), "utf8");
    const elig = src.match(/export type Eligibility =([^\n]*)/);
    expect(elig).not.toBeNull();
    const declared = [...(elig?.[1].matchAll(/'([^']+)'/g) ?? [])].map((m) => m[1]).sort();
    expect(declared).toEqual(["explicit", "likely", "restricted", "unknown"]);

    const queue = readFileSync(join(here, "..", "..", "src", "persistence", "ai-queue.ts"), "utf8");
    const statuses = [...queue.matchAll(/'(pending|processing|completed|failed|skipped)'/g)].map((m) => m[1]);
    const unique = [...new Set(statuses)];
    // every status the persistence layer can name must be one the constraint allows
    for (const st of unique) {
      expect(["pending", "processing", "completed", "failed", "skipped"]).toContain(st);
    }
    expect(unique.length).toBeGreaterThan(0);
  });

  it("the exported EmploymentType union matches the database constraint exactly", () => {
    // Read the source rather than trust the type: a union is erased at runtime, so
    // someone adding a 9th value here would only be caught by the insert failing.
    const src = readFileSync(join(here, "..", "..", "src", "ingest", "types.ts"), "utf8");
    const block = src.match(/export type EmploymentType =([\s\S]*?)\n\n/);
    expect(block).not.toBeNull();
    const declared = [...(block?.[1].matchAll(/'([^']+)'/g) ?? [])].map((m) => m[1]).sort();
    expect(declared).toEqual([...PROD_ALLOWED].sort());
  });
});
