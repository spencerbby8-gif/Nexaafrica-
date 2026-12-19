/**
 * The parity gate's verdict is computed by these two functions, so they are the last
 * place a bug may hide. Both failure directions are pinned: over-eager normalisation
 * (which manufactured the phantom "12 missing constraints") and too-little
 * normalisation (which reports engine pretty-printing as drift).
 */
import { describe, expect, it } from "vitest";
import { norm, canon } from "../../scripts/parity-normalise.mjs";

describe("norm", () => {
  it("collapses newlines and indentation to single spaces", () => {
    expect(norm("CHECK (\n    (status = ANY\n      (ARRAY['pending'::text]))")).toBe(
      "CHECK ( (status = ANY (ARRAY['pending'::text]))",
    );
  });

  it("must NOT consume alphabetic characters — the escaping bug this replaced did", () => {
    // A Postgres pattern that lost its backslash became 's+' and deleted every 's'.
    const def = "CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'skipped'::text])))";
    expect(norm(def)).toBe(def);
    expect(norm(def)).toContain("status");
    expect(norm(def)).toContain("skipped");
    expect(norm(def).length).toBe(def.length);
  });

  it("is idempotent", () => {
    const raw = "FOREIGN KEY (job_id)  REFERENCES\n jobs(id) ON DELETE CASCADE";
    expect(norm(norm(raw))).toBe(norm(raw));
  });
});

describe("canon", () => {
  it("treats ARRAY element order as equal", () => {
    const prod = "CHECK (((salary_period IS NULL) OR (salary_period = ANY (ARRAY['year'::text, 'month'::text, 'week'::text, 'day'::text, 'hour'::text]))))";
    const staging = "CHECK (((salary_period IS NULL) OR (salary_period = ANY (ARRAY['hour'::text, 'day'::text, 'week'::text, 'month'::text, 'year'::text]))))";
    expect(canon(prod)).toBe(canon(staging));
  });

  it("still reports a genuinely different value set", () => {
    const prod = "CHECK ((employment_type = ANY (ARRAY['full_time'::text, 'part_time'::text])))";
    const wrong = "CHECK ((employment_type = ANY (ARRAY['full-time'::text, 'part-time'::text])))";
    expect(canon(prod)).not.toBe(canon(wrong));
  });

  it("leaves non-ARRAY definitions untouched", () => {
    const def = "UNIQUE NULLS NOT DISTINCT (source, source_id)";
    expect(canon(def)).toBe(def);
  });

  it("keeps PRIMARY KEY / FOREIGN KEY text exact", () => {
    expect(canon("PRIMARY KEY (id)")).toBe("PRIMARY KEY (id)");
    expect(canon("FOREIGN KEY (category) REFERENCES categories(slug) ON UPDATE CASCADE")).toBe(
      "FOREIGN KEY (category) REFERENCES categories(slug) ON UPDATE CASCADE",
    );
  });
});
