import type { Metadata } from 'next'
import Link from 'next/link'
import { SiteShell } from '@/components/site-shell'
import { CompanyAvatar } from '@/components/company-avatar'

import { breadcrumbJsonLd, itemListJsonLd, jsonLdString } from '@/lib/seo'
import { getCompanies } from '@/lib/companies'

export const revalidate = 600

export const metadata: Metadata = {
  title: 'Companies hiring remote talent in Africa',
  description:
    'Browse companies actively hiring remote engineers, designers, and operators open to candidates across Africa. Direct apply, no fees.',
  alternates: { canonical: '/companies' },
  openGraph: {
    title: 'Companies hiring remote talent in Africa',
    description:
      'Browse companies actively hiring remote engineers, designers, and operators open to candidates across Africa.',
    type: 'website',
  },
}

export default async function CompaniesIndexPage({searchParams}:{searchParams:Promise<{q?:string}>}) {
  const input = (await searchParams).q
  const q = typeof input === 'string' ? input.trim().slice(0,100) : ''
  const directory = await getCompanies(200)
  const companies = directory.filter(c=>c.name.toLowerCase().includes(q.toLowerCase()))

  const breadcrumbs = breadcrumbJsonLd([
    { name: 'Nexa', url: '/' },
    { name: 'Companies', url: '/companies' },
  ])
  const itemList = itemListJsonLd(
    'Companies hiring remote in Africa',
    companies.slice(0, 50).map((c) => ({
      name: c.name,
      url: `/companies/${c.slug}`,
    })),
  )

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

      <div className="mx-auto max-w-5xl px-4 pt-8 sm:px-6 sm:pt-10">
        <nav className="text-xs text-muted-foreground" aria-label="Breadcrumb">
          <Link href="/" className="hover:text-foreground">Nexa</Link>
          <span className="px-1.5">/</span>
          <span className="text-foreground/80">Companies</span>
        </nav>

        <header className="mt-4 max-w-2xl">
          <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
            Companies hiring remote talent
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
            {directory.length} names from active listings. A directory entry is not an endorsement or a verified legal identity.
          </p>
        </header>

        <form className="mt-6 flex gap-2" action="/companies" role="search">
          <input className="nx-field flex-1" type="search" name="q" defaultValue={q} maxLength={100} aria-label="Company name" placeholder="Find a company" />
          <button className="nx-action">Search</button>
        </form>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <span>{companies.length} results {q && <Link className="nx-link ml-3" href="/companies">Clear</Link>}</span>
          <Link className="nx-link" href="/research">Published research →</Link>
        </div>
        {companies.length === 0 ? (
          <p className="mt-10 text-sm text-muted-foreground">
            {q?'No matching company. Try a shorter name.':'No companies indexed yet. Check back soon.'}
          </p>
        ) : (
          <ul className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {companies.map((c) => (
              <li key={c.slug}>
                <Link
                  href={`/companies/${c.slug}`}
                  className="group flex items-center gap-3 rounded-lg border border-border/70 bg-card/50 px-4 py-3.5 transition-colors hover:border-foreground/30 hover:bg-card"
                >
                  <CompanyAvatar name={c.name} src={c.logo} size={40} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {c.name}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {c.jobCount} open {c.jobCount === 1 ? 'role' : 'roles'}
                      {c.africaFriendlyCount > 0
                        ? ` · ${c.africaFriendlyCount} with Africa signals`
                        : ''}
                    </p>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}

        <div className="h-14" />
      </div>
    </SiteShell>
  )
}
