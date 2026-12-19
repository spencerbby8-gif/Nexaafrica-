/**
 * Pure text normalisation for the schema-parity diff, kept separate from
 * scripts/staging-parity-diff.mjs so it can be unit-tested without a database: the diff
 * script connects on import.
 *
 * These two functions decide whether production and the rebuilt staging schema "match",
 * so a bug here is a silent false PASS or a permanently red gate. History: the whitespace
 * collapse used to be a Postgres regexp_replace inside a JS template literal, where
 * losing one backslash turns '\s+' into 's+' and deletes every letter "s" from the
 * definitions ("status" became " tatu "). See test/unit/schema-parity-normalise.test.ts.
 */
export function norm(v) {
  return String(v ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Sort the elements of every ARRAY[...] list.
 *
 * Production stores jobs_salary_period_check as ARRAY['year','month','week','day','hour']
 * and the migration chain produces the same five values in a different order. The
 * predicate is `col = ANY (ARRAY[...])`, so element order carries no semantics; treating
 * it as drift would leave the gate permanently red for nothing, and silently ignoring it
 * would hide real enum drift. So it is normalised here and reported on stdout.
 */
export function canon(v) {
  const t = norm(v);
  return t.replace(/ARRAY\[[^\]]*\]/g, (m) => {
    const items = m.slice(6, -1).split(",").map((x) => x.trim()).filter(Boolean).sort();
    return `ARRAY[${items.join(", ")}]`;
  });
}
