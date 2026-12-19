import Link from 'next/link'
import { Search } from 'lucide-react'

import type { Category } from '@/lib/types'

export function Hero({
  categories,
  jobCount,
}: {
  categories: Category[]
  jobCount?: number
}) {
  return (
    <section className="relative overflow-hidden border-b border-border bg-[radial-gradient(ellipse_at_80%_50%,#10322f,transparent_54%)]">
      <div className="mx-auto relative max-w-6xl px-4 py-10 sm:px-6 lg:py-16">
        <svg aria-hidden="true" viewBox="0 0 420 400" className="pointer-events-none absolute top-1/2 right-0 hidden w-[37%] -translate-y-1/2 lg:block">
          <defs>
            <pattern id="land" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.45" fill="#5ceab2" /></pattern>
            <radialGradient id="ocean" cx="35%" cy="30%" r="72%"><stop stopColor="#184d44"/><stop offset="1" stopColor="#07191e"/></radialGradient>
          </defs>
          <circle cx="206" cy="201" r="172" fill="url(#ocean)" stroke="#418678"/>
          <g fill="none" stroke="#76e8be" strokeOpacity=".18">
            {[52,103,145].map(r=><ellipse key={r} cx="206" cy="201" rx={r} ry="172"/>)}
            {[-130,-90,-45,0,45,90,130].map(y=><ellipse key={y} cx="206" cy={201+y} rx={Math.sqrt(172**2-y**2)} ry="11"/>)}
            <ellipse cx="206" cy="201" rx="208" ry="60" transform="rotate(-24 206 201)"/>
          </g>
          <path fill="url(#land)" d="M92 137l19-17 7-17 53-13 12 18 31 9 7-9 32 4 20 38 21 29 27-6-10 21-26 25-5 20 7 24-22 14-6 24-25 30-25 3-12-27-14-39 8-23-12-28 5-14-24-12-51 8-26-29zM305 260l12-9-7 35-12 9-4-14z"/>
          <g stroke="#98ffce" fill="none"><path d="M165 190Q131 35 300 68M165 190Q230 108 276 226M276 226Q292 314 223 318" strokeDasharray="4 4"/>
            {[[165,190],[276,226],[223,318],[300,68]].map(([x,y])=><g key={x}><circle cx={x} cy={y} r="11" strokeOpacity=".6"/><circle cx={x} cy={y} r="4" fill="white"/></g>)}
          </g>
        </svg>
        <div className="max-w-2xl lg:w-[60%]">
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-accent">
          Remote job discovery {jobCount ? ` · ${jobCount} listed` : ''}
        </p>
        <h1 className="mt-4 text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:text-[64px] md:leading-[1.05]">
          Remote work for <br/><span className="text-accent">African talent.</span>
        </h1>
        <p className="mt-5 max-w-2xl text-pretty text-base leading-relaxed text-muted-foreground sm:text-lg">
          Find global roles, check hiring restrictions and explore the evidence behind each listing.
        </p>

        <form
          action="/jobs"
          className="mt-6 flex w-full items-center gap-2 rounded-lg border border-border/70 bg-card p-1.5 focus-within:border-foreground/30"
          role="search"
        >
          <label htmlFor="q" className="sr-only">
            Search roles
          </label>
          <Search className="ml-2 h-4 w-4 text-muted-foreground" aria-hidden />
          <input
            id="q"
            name="q"
            type="search"
            inputMode="search"
            placeholder="Job title or company"
            className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
          <button
            type="submit"
            className="h-11 shrink-0 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent/90"
          >
            Search
          </button>
        </form>

        <div className="mt-5 flex flex-wrap gap-1.5">
          {categories.slice(0, 6).map((c) => (
            <Link
              key={c.slug}
              href={`/jobs/${c.slug}/worldwide`}
              className="rounded-full border border-border bg-secondary px-3 py-2 text-xs text-foreground/80 transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              {c.title}
            </Link>
          ))}
        </div>

        </div>
      </div>
    </section>
  )
}
