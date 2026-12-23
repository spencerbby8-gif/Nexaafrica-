import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { SiteShell } from '@/components/site-shell'
import { CompanyAvatar } from '@/components/company-avatar'
import { JobFeed } from '@/components/job-feed'
import { getPublishedInvestigations } from '@/lib/research/queries'
import {
  breadcrumbJsonLd,
  itemListJsonLd,
  jsonLdString,
  organizationJsonLd,
} from '@/lib/seo'
import { getCompanyBySlug } from '@/lib/companies'
import { getCategories } from '@/lib/queries'
import { ogImage } from '@/lib/og'

export const revalidate = 600

type Params = { slug: string }

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}): Promise<Metadata> {
  const { slug } = await params
  const result = await getCompanyBySlug(slug)
  // [404-INTEGRITY] notFound at metadata time keeps the 404 head clean.
  if (!result) notFound()
  const { company } = result
  const title = `${company.name} — open remote roles`
  const description = `${company.jobCount} open remote ${
    company.jobCount === 1 ? 'role' : 'roles'
  } at ${company.name}. Source-screened listings with external application links.`
  const ogUrl = ogImage({
    kind: 'company',
    title: company.name,
    subtitle: `${company.jobCount} open remote ${company.jobCount === 1 ? 'role' : 'roles'}`,
    meta: 'Source-screened listings',
  })
  return {
    title,
    description,
    alternates: { canonical: `/companies/${slug}` },
    openGraph: {
      title,
      description,
      type: 'website',
      images: [{ url: ogUrl, width: 1200, height: 630, alt: company.name }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [ogUrl],
    },
  }
}

export default async function CompanyDetailPage({
  params,
}: {
  params: Promise<Params>
}) {
  const { slug } = await params
  const result = await getCompanyBySlug(slug)
  if (!result) notFound()
  const { company, jobs } = result
  const allCategories = await getCategories()
  const categoryTitleBySlug = new Map(allCategories.map((c) => [c.slug, c.title]))

  const breadcrumbs = breadcrumbJsonLd([
    { name: 'Nexa', url: '/' },
    { name: 'Companies', url: '/companies' },
    { name: company.name, url: `/companies/${slug}` },
  ])
  const org = organizationJsonLd({
    name: company.name,
    logo: company.logo,
  })
  const itemList = itemListJsonLd(
    `Open roles at ${company.name}`,
    jobs.slice(0, 20).map((j) => ({
      name: j.title,
      url: `/role/${j.slug}`,
    })),
  )

  const reports = await getPublishedInvestigations().then(rows=>rows.filter(r=>r.company===company.name)).catch(()=>null)
  return (
    <SiteShell>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(breadcrumbs) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(org) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(itemList) }}
      />

      <div className="mx-auto max-w-5xl px-4 pt-8 sm:px-6 sm:pt-10">
        <nav className="text-xs text-muted-foreground" aria-label="Breadcrumb">
          <Link href="/" className="hover:text-foreground">Nexa</Link>
          <span className="px-1.5">/</span>
          <Link href="/companies" className="hover:text-foreground">Companies</Link>
          <span className="px-1.5">/</span>
          <span className="text-foreground/80">{company.name}</span>
        </nav>

        <header className="mt-4 flex items-start gap-4">
          <CompanyAvatar name={company.name} src={company.logo} size={56} />
          <div className="min-w-0 flex-1">
            <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
              {company.name}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {company.jobCount} open remote{' '}
              {company.jobCount === 1 ? 'role' : 'roles'} on Nexa
              {company.africaFriendlyCount > 0
                ? `, ${company.africaFriendlyCount} with Africa hiring signals.`
                : '.'}{' '}
              Application links may lead to an employer site or a third-party job board. Nexa charges no application fees.
            </p>
          </div>
        </header>

        <section className="mt-7 space-y-3 rounded-2xl bg-card p-5 text-sm">
          <h2 className="text-lg font-semibold">What the listings establish</h2>
          <dl className="grid gap-4 sm:grid-cols-3">
            <div><dt className="text-muted-foreground">Source</dt><dd>Job listings grouped by name</dd></div>
            <div><dt className="text-muted-foreground">Latest posting</dt><dd>{Date.parse(company.latestJobAt) ? new Date(company.latestJobAt).toLocaleDateString('en-GB') : 'Not stated'}</dd></div>
            <div><dt className="text-muted-foreground">Ownership & legal identity</dt><dd>Not established by listings</dd></div>
          </dl>
          <div className="border-t pt-4">
            <h3 className="font-semibold">Published investigations</h3>
            {reports?.length ? reports.map(r=><Link className="nx-link block" key={r.id} href={`/research/${r.id}`}>Same-name report · {new Date(r.published_at).toLocaleDateString('en-GB')} →</Link>) : <p className="mt-1 text-muted-foreground">{reports?'No exact name match among recent editions. This is not a negative finding.':'Research currently unavailable.'}</p>}
            <Link href="/research" className="nx-link">All research →</Link>
          </div>
        </section>

        <section className="mt-8">
          <h2 className="text-sm font-medium text-muted-foreground">
            Open at {company.name}
          </h2>
          <div className="mt-3">
            <JobFeed jobs={jobs} />
          </div>
        </section>

        {company.categories.length > 1 && (
          <section className="mt-12 border-t border-border/60 pt-6">
            <h2 className="text-sm font-medium text-muted-foreground">
              Categories at {company.name}
            </h2>
            <ul className="mt-3 flex flex-wrap gap-1.5">
              {company.categories.map((cat) => (
                <li key={cat}>
                  <Link
                    href={`/jobs/${cat}/worldwide`}
                    className="rounded-md border border-border/70 bg-secondary px-3 py-1.5 text-xs text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
                  >
                    Remote {(categoryTitleBySlug.get(cat) ?? cat).toLowerCase()}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="mt-12 border-t border-border/60 pt-8">
          <h2 className="text-balance text-lg font-semibold tracking-tight sm:text-xl">
            About hiring at {company.name}
          </h2>
          <div className="mt-4 max-w-3xl space-y-4 text-[15px] leading-relaxed text-muted-foreground">
            <p>
              Listings may come from employer pages or third-party boards. Source and AI checks inform visibility; inclusion does not independently authenticate the employer or employment terms. Freshness checks cannot guarantee immediate detection of a closed role.
            </p>
            <p>
              Use the external application link and confirm the recipient and terms. Nexa does not charge application fees. If a role on this page looks suspicious,{' '}
              <Link
                href="/contact"
                className="text-foreground underline-offset-4 hover:underline"
              >
                tell us
              </Link>
              .
            </p>
          </div>
        </section>

        <div className="h-14" />
      </div>
    </SiteShell>
  )
}
