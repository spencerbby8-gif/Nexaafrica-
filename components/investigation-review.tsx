import 'server-only'
import { createServiceClient } from '@/lib/supabase/service'
import { stagingTruth } from '@/lib/research/truth-query'

type Row = {
  slot: number; title: string; company: string; geography: string; current: boolean
  status: string | null; version: string; origin: string; channel: string | null
  editorial: { heading: string; text: string; citations: number[] }[] | null
  scores: Record<string, {points: number | null; reason: string; citations: number[]}>
  refs: {text: string; sources: (number | 'snapshot')[]}[]
}
type Batch = { run: string; asOf: string; items: Row[]; sources: Record<number, {url: string; status: string; at: string; published: string | null}> }

// Render only inside the existing admin gate. No client component, public query or publish action.
export async function InvestigationReview() {
  if (!stagingTruth) return null
  const { data, error } = await createServiceClient().rpc('truth2_review')
  if (error || !data) return <p id="briefings">Private pilot unavailable.</p>
  const batch = data as Batch
  const stale = batch.items.filter(row=>!row.current)
  const current = batch.items.filter(row=>row.current)
  return <section id="briefings" className="my-8 space-y-3">
    <h2 className="text-xl font-semibold">Applicant briefing previews · private staging</h2>
    <p className="text-sm text-muted-foreground">Snapshot {batch.asOf} · {batch.run}. Scores measure evidence, not probabilities. Higher review risk means more checks needed. Nothing here is published.</p>
    <div className="flex flex-wrap gap-4 rounded-xl bg-card p-4 text-sm">
      <strong>{batch.items.length} briefings</strong><span className="text-amber-300">{stale.length} stale · shown first</span>
      <span>{current.length} current snapshots</span><span>{Object.keys(batch.sources).length} source records</span>
    </div>
    {[...stale,...current].map(row => {
      const anchor = `pilot-${row.slot}-`
      const cite = (refs:number[]) => refs.map(n => <a key={n} href={`#${anchor}${n}`} className="ml-1 underline">[{n}]</a>)
      const group = (label: string, match: RegExp) => {
        const ids = row.refs.flatMap((r,i) => match.test(r.text) ? [i+1] : [])
        return <div className="rounded-lg border p-3"><dt className="font-medium">{label}</dt><dd>{ids.length ? <>Inspect evidence {cite(ids)}</> : 'Not established'}</dd></div>
      }
      return <details key={row.slot} className="rounded-xl border p-4">
        <summary className="cursor-pointer font-medium">{row.company} · {row.title} — {row.current ? row.geography : 'stale — recheck required'}</summary>
        <div className="mt-4 space-y-4 text-sm">
          <p>{row.version} · Model: {row.status ?? 'pending'}</p>
          <aside className="rounded-lg bg-muted p-4">
            <strong>Before you apply</strong>
            <p>{!row.current ? 'Stale record. Recheck the original role.' : row.channel ? 'Role matched, not proof of eligibility or successful submission.' : 'Employer route unknown. Start from the company careers page.'}</p>
            <p>Confirm residence, work authorization and required hours. Never pay a recruitment fee.</p>
          </aside>
          <dl className="grid gap-2 sm:grid-cols-2">
            {group('Listing facts · not employer proof', /board location:/)}
            {group(row.current ? 'Verified link · not legal identity' : 'Historical link only', /^Matched employer-linked/)}
            {group('Employer statements · self-reported', /^(Company description|Employer history)/)}
            {group('External reporting · independence unconfirmed', /headline only|Unverified reporting/)}
            {group('Disputed or conflicting · check scope', /Disputed|conflict/i)}
            {group('Restrictions to check', /^(authorization|residence|hours|exclusion):/)}
            {group('Unknowns · not a clearance', /not established|unconfirmed|unknown/i)}
            {group('Unverified records or complaints', /^Unverified (record|complaint)/)}
          </dl>
          {row.current && row.editorial && row.version !== 'truth-3-private' ? row.editorial.map(p => <div key={p.heading}><strong>{p.heading}</strong><p>{p.text} {cite(p.citations)}</p></div>) : <p>No current reviewed briefing. Do not infer permission to apply.</p>}
          {row.current && row.channel && <a className="block underline" href={row.channel} target="_blank" rel="noopener noreferrer">Inspect employer channel</a>}
          <dl className="grid gap-3 sm:grid-cols-2">{Object.entries(row.scores).map(([key,s]) => <div key={key} className="rounded-lg border p-3"><dt className="font-medium">{key} · {s.points === null ? 'unknown' : `${s.points}/100`}</dt><dd>{s.reason} {cite(s.citations)}</dd></div>)}</dl>
          <h3 className="font-semibold">Evidence ledger</h3>
          <p>Source dates are not event dates. Blocked pages, headlines and complaints are not verified findings.</p>
          {row.refs.map((r,i) => <div className="scroll-mt-24 break-all rounded-lg p-2 target:bg-secondary" key={i} id={anchor+(i+1)}><p>[{i+1}] {r.text}</p>
            {r.sources.map(id => {
              if(id==='snapshot') return <a className="underline" key={id} href={row.origin} rel="noreferrer" target="_blank">Ingest snapshot · board link</a>
              const s=batch.sources[id]
              if(!s || !s.url.startsWith('https://')) return null
              return <p key={id} className="text-xs text-muted-foreground"><a className="underline" href={s.url} target="_blank" rel="noreferrer">{s.url}</a> · {s.status} · {s.at}{s.published && ` · source date ${s.published}`}</p>
            })}
          </div>)}
        </div>
      </details>
    })}
  </section>
}
