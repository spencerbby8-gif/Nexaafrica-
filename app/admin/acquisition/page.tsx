import { requireAdmin } from "@/lib/server/admin"
import { createServiceClient } from "@/lib/supabase/service"
import { SiteShell } from "@/components/site-shell"

export const dynamic = "force-dynamic"
export const metadata = { title: "Acquisition Engine — Admin", robots: { index: false, follow: false } }

export default async function AcquisitionAdminPage() {
  await requireAdmin("/admin/acquisition")

  const supabase = createServiceClient()

  const observed = new Date().toISOString()
  const since = (hours: number) => new Date(Date.parse(observed) - hours * 3600000).toISOString()
  const [history, added, changed, overdue, expired, duplicates] = await Promise.all([
    supabase.from('ingest_runs').select('source,ok,ran_at,fetched,inserted,skipped,rejected')
      .gte('ran_at',since(24)).lte('ran_at',observed).order('ran_at',{ascending:false}).limit(1000),
    supabase.from('jobs').select('id',{count:'exact',head:true}).gte('created_at',since(24)),
    supabase.from('jobs').select('id',{count:'exact',head:true}).gte('materially_changed_at',since(24)),
    supabase.from('jobs').select('id',{count:'exact',head:true}).eq('is_active',true).lt('last_seen_at',since(48)),
    supabase.from('jobs').select('id',{count:'exact',head:true}).lte('expires_at',observed),
    supabase.from('jobs').select('id',{count:'exact',head:true}).not('duplicate_of','is',null),
  ])
  const runs = history.data || []
  const sources = Array.from(new Set(runs.map(r=>String(r.source))))
  const metrics = [ ['New rows · 24h',added.count],['Recorded material changes · 24h',changed.count],
    ['Active rows not seen in 48h',overdue.count],['Past source deadline',expired.count],['Linked duplicates',duplicates.count] ] as const
  return (
    <SiteShell>
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
        <h1 className="text-2xl font-semibold tracking-tight">Job acquisition</h1>
        <p className="mt-2 text-sm text-muted-foreground">Database observation: <time dateTime={observed}>{observed}</time>. Job rows before public screening.</p>
        <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {metrics.map(([label,count])=><div key={label} className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">{label}</p><p className="mt-2 text-2xl font-semibold">{count ?? 'Unknown'}</p>
          </div>)}
        </div>
        <h2 className="mt-8 font-semibold">Provider runs · last 24 hours</h2>
        <p className="mt-2 text-xs text-muted-foreground">Latest 1,000 ingest_runs records at most. A successful fetch is not proof of a job opening. Skips are not necessarily duplicates.</p>
        {history.error ? <p>Run history unavailable.</p> : !runs.length ? <p>No recorded runs in this interval.</p> :
          <div className="mt-4 overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-left text-xs whitespace-nowrap">
              <thead><tr>{['Source','Last attempt (UTC)','Last success (UTC)','OK / attempts','Failed','Fetched','Inserted','Skipped','Rejected'].map(label=><th key={label} className="p-3">{label}</th>)}</tr></thead>
              <tbody>{sources.map(source=>{
                const group=runs.filter(r=>r.source===source)
                const ok=group.filter(r=>r.ok===true)
                const sum=(key:'fetched'|'inserted'|'skipped'|'rejected')=>group.some(r=>r[key]==null) ? 'Unknown' : group.reduce((n,r)=>n+Number(r[key]),0)
                const stamp=(t?:string)=>t ? new Date(t).toISOString().slice(0,19).replace('T',' ') : 'Not observed'
                return <tr key={source} className="border-t border-border"><td className="p-3">{source}</td>
                  <td className="p-3">{stamp(group[0].ran_at)}</td><td className="p-3">{stamp(ok[0]?.ran_at)}</td>
                  <td className="p-3"><meter min={0} max={group.length} value={ok.length} aria-label={`${source} reported successes`}/> {ok.length}/{group.length}</td>
                  <td className="p-3">{group.filter(r=>r.ok===false).length}</td>
                  <td className="p-3">{sum('fetched')}</td><td className="p-3">{sum('inserted')}</td><td className="p-3">{sum('skipped')}</td><td className="p-3">{sum('rejected')}</td></tr>
              })}</tbody>
            </table>
          </div>}
      </div>
    </SiteShell>
  )
}
