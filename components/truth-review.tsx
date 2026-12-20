import type { report } from "../lib/research/truth";
type Draft = ReturnType<typeof report> & {
  analysis?: { highlights: number[]; skipped?: string; model?: string };
};
export type Review = {
  id: string;
  status: string;
  error_type: string | null;
  report: Draft | null;
  scope: { report?: Draft };
};
export function TruthReview({ rows }: { rows: Review[] }) {
  if (!rows.length) return null;
  return (
    <section
      className="mt-8 rounded-2xl border p-5"
      aria-labelledby="truth-heading"
    >
      <h2 id="truth-heading" className="text-lg font-semibold">
        Job truth · Staging review
      </h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Private evidence snapshots · {rows.length} investigations. Model
        selections highlight excerpts, not verdicts.
      </p>
      {["eligible", "restricted", "not eligible", "uncertain"].map((group) => {
        const items = rows.filter(
          (x) => (x.report || x.scope.report)?.geo.outcome === group,
        );
        return (
          <section key={group} className="mt-5">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider">
              {group} · {items.length}
            </h3>
            {items.map((row) => {
              const r = (row.report || row.scope.report)!;
              return (
                <details key={row.id} className="border-t py-3 text-sm">
                  <summary className="cursor-pointer font-medium">
                    {r.origin.company} · {r.origin.title}{" "}
                    <span className="text-muted-foreground">
                      {" "}
                      / {r.origin.source} ·{" "}
                      {row.status === "failed"
                        ? "Review failed · source draft only"
                        : r.analysis?.model
                          ? "AI excerpts"
                          : row.status === "reviewed"
                            ? "No excerpts"
                            : "Pending"}
                    </span>
                  </summary>
                  <p className="my-3 break-words">
                    {r.origin.source_id} · {r.origin.location} · Posted{" "}
                    {r.origin.posted_at || "unknown"} ·{" "}
                    <a
                      className="underline"
                      href={r.origin.apply_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Original posting
                    </a>
                  </p>
                  {row.error_type && <p role="alert">{row.error_type}</p>}
                  {r.possibleDuplicates.length > 0 && (
                    <p>
                      Possible cross-board match. Do not count copies as
                      corroboration.
                    </p>
                  )}
                  <dl className="my-4 grid gap-3 sm:grid-cols-2">
                    {Object.entries(r.assessments).map(
                      ([label, [value, why]]) => (
                        <div className="rounded-xl border p-3" key={label}>
                          <dt className="text-xs text-muted-foreground">
                            {label}
                          </dt>
                          <dd className="mt-1">
                            <strong>{value}</strong>
                            <p className="mt-1">{why}</p>
                          </dd>
                        </div>
                      ),
                    )}
                  </dl>
                  <p>
                    Explicit African locations:{" "}
                    {r.geo.countries.join(", ") || "none confirmed"}
                  </p>
                  <p>Unknown: {r.unknown.join("; ")}.</p>
                  <h4 className="mt-5 font-semibold">Retained evidence</h4>
                  {r.evidence.map((e, i) => (
                    <blockquote
                      key={i}
                      className="my-3 break-words border-l-2 pl-3"
                    >
                      <p>
                        {e.topic} · {e.status} · {e.confidence} confidence{" "}
                        {r.analysis?.highlights.includes(i) && "· AI selection"}
                      </p>
                      <p>“{e.quote}”</p>
                      <a
                        className="underline"
                        href={e.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {e.name}
                      </a>{" "}
                      · published {e.published || "unknown"} · retrieved{" "}
                      {e.retrieved}
                    </blockquote>
                  ))}
                  {r.sources
                    .filter((s) => s.status !== "fetched")
                    .map((s) => (
                      <p className="break-all" key={s.id}>
                        {s.status} {s.http_status} · {s.url} · {s.fetched_at}
                      </p>
                    ))}
                </details>
              );
            })}
          </section>
        );
      })}
    </section>
  );
}
