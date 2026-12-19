import { mentionsLocation } from '@/lib/jobs/listing-labels'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { SiteShell } from '@/components/site-shell'
import { JobFeed } from '@/components/job-feed'
import { TrustStrip } from '@/components/trust-strip'
import { IntentRail } from '@/components/intent-rail'
import { FAQ } from '@/components/faq'
import { breadcrumbJsonLd, itemListJsonLd, jsonLdString } from '@/lib/seo'
import { COUNTRIES, getCountry } from '@/lib/countries'
import { getCategories, getJobsWithAI } from '@/lib/queries'

export const revalidate = 120

type Params = { country: string }

export async function generateStaticParams() {
  return COUNTRIES.map((c) => ({ country: c.slug }))
}

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}): Promise<Metadata> {
  const { country } = await params
  const c = getCountry(country)
  if (!c) return {}
  const hasRoles = (await getJobsWithAI({country:c.slug === 'worldwide' ? undefined : c.name,limit:1})).length > 0
  const title = c.slug === 'worldwide'
    ? 'Remote jobs across regions'
    : `Remote job search · ${c.name}`
  const description = `Explore remote roles and check hiring requirements for ${c.name}.` 
  return {
    title,
    description,
    ...(!hasRoles ? {robots:{index:false,follow:true}} : {}),
    alternates: { canonical: `/remote-jobs/${c.slug}` },
    openGraph: { title, description, type: 'website' },
    twitter: { card: 'summary', title, description },
  }
}

export default async function CountryHubPage({
  params,
}: {
  params: Promise<Params>
}) {
  const { country } = await params
  const c = getCountry(country)
  if (!c) notFound()

  const filter = c.slug === 'worldwide'
    ? { openToAfrica: false, limit: 60 }
    : c.isAfrican
      ? { openToAfrica: true, limit: 60 }
      : { country: c.name, limit: 60 }

  const [jobs, categories] = await Promise.all([
    getJobsWithAI(filter),
    getCategories(),
  ])

  const named = c.isAfrican ? jobs.filter(job=>mentionsLocation(job,c.name)) : []
  const broader = jobs.filter(job=>!named.includes(job))
  const breadcrumbs = breadcrumbJsonLd([
    { name: 'Nexa', url: '/' },
    { name: 'Remote jobs', url: '/jobs' },
    { name: c.name, url: `/remote-jobs/${c.slug}` },
  ])

  const itemList = itemListJsonLd(
    `Remote jobs in ${c.name}`,
    jobs.slice(0, 20).map((j) => ({
      name: `${j.title} at ${j.company}`,
      url: `/role/${j.slug}`,
    })),
  )

  const heroTitle = c.slug === 'worldwide'
    ? 'Remote jobs across regions'
    : `Remote job search · ${c.name}`

  return (
    <SiteShell>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(breadcrumbs) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(itemList) }}
      />

      <div className="mx-auto max-w-6xl px-4 pt-8 sm:px-6 sm:pt-10">
        <nav className="text-xs text-muted-foreground" aria-label="Breadcrumb">
          <Link href="/" className="hover:text-foreground">Nexa</Link>
          <span className="px-1.5">/</span>
          <Link href="/jobs" className="hover:text-foreground">Remote jobs</Link>
          <span className="px-1.5">/</span>
          <span className="text-foreground/80">{c.name}</span>
        </nav>

        <header className="mt-4 max-w-2xl">
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
            {heroTitle}
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
            {jobs.length} listings shown. {c.isAfrican ? `A location mention is not confirmation of eligibility in ${c.name}. Other listings have broader Africa signals only.` : 'Check hiring restrictions in the original listing.'}
          </p>
        </header>

        <div className="mt-5">
          <TrustStrip />
        </div>

        <div className="mt-6 border-t border-border/60 pt-6">
          <IntentRail />
        </div>

        {c.isAfrican && <section className="mt-8 space-y-4">
          <h2 className="text-lg font-semibold">Location field names {c.name} · {named.length}</h2>
          {named.length ? <JobFeed jobs={named}/> : <p className="text-sm text-muted-foreground">No exact location mentions in this selection. This does not rule out eligibility.</p>}
        </section>}
        {(broader.length > 0 || !c.isAfrican) && <section className="mt-8 space-y-4">
          <h2 className="text-lg font-semibold">{c.isAfrican ? 'Other Africa-wide leads' : 'Remote listings'} · {broader.length}</h2>
          <JobFeed jobs={broader} />
        </section>}

        <section className="mt-12 border-t border-border/60 pt-6">
          <h2 className="text-sm font-medium text-muted-foreground">
            Browse by category in {c.name}
          </h2>
          <ul className="mt-3 flex flex-wrap gap-1.5">
            {categories.map((cat) => (
              <li key={cat.slug}>
                <Link
                  href={`/jobs/${cat.slug}/${c.slug}`}
                  className="rounded-md border border-border/70 bg-secondary px-3 py-1.5 text-xs text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
                >
                  Remote {cat.title.toLowerCase()} jobs in {c.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section className="mt-12 border-t border-border/60 pt-8">
          <h2 className="text-balance text-lg font-semibold tracking-tight sm:text-xl">
            Hiring reality in {c.name}
          </h2>
          <div className="mt-4 max-w-3xl space-y-4 text-[15px] leading-relaxed text-muted-foreground">
            <p>Check the original listing for work authorization, residence and time-zone requirements. A country mention is not a hiring guarantee.</p>
            <p>
              Nexa screens listings but cannot guarantee they are still open. Confirm the hiring entity and the application destination. Nexa does not charge applicants.
            </p>
          </div>
        </section>

        <section className="mt-12 border-t border-border/60 pt-6">
          <h2 className="text-sm font-medium text-muted-foreground">
            Other countries hiring remote
          </h2>
          <ul className="mt-3 flex flex-wrap gap-1.5">
            {COUNTRIES.filter((other) => other.slug !== c.slug).map((other) => (
              <li key={other.slug}>
                <Link
                  href={`/remote-jobs/${other.slug}`}
                  className="rounded-md border border-border/70 bg-secondary px-3 py-1.5 text-xs text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
                >
                  {other.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <div className="mt-12 border-t border-border/60 pt-10">
          <FAQ />
        </div>

        <div className="h-14" />
      </div>
    </SiteShell>
  )
}
