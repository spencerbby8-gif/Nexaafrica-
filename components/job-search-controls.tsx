'use client'

import { useState } from 'react'
import Link from 'next/link'
import { levels } from '@/lib/jobs/filters'
import { Search } from 'lucide-react'
import type { Category } from '@/lib/types'
import { useSearchParams } from 'next/navigation'
import Form from 'next/form'
import { useFormStatus } from 'react-dom'

function SubmitSearch() {
  const { pending } = useFormStatus()
  return (
    <button type="submit" className="nx-action">
      {pending ? 'Searching…' : 'Search'}
    </button>
  )
}

export function JobSearchControls({ categories }: { categories: Category[] }) {
  const params = useSearchParams()
  const [offline, setOffline] = useState(false)
  return (
    <Form
      onSubmit={(e) => {
        if (!navigator.onLine) {
          e.preventDefault()
          setOffline(true)
        } else setOffline(false)
      }}
      action="/jobs"
      role="search"
      className="mt-6 space-y-3 border-b pb-4"
    >
      {offline && (
        <p className="text-sm" role="alert">
          You’re offline. Your filters are still here. Reconnect and press
          Search again.
        </p>
      )}
      {['remote', 'africa'].map((key) =>
        params.get(key) === '1' ? (
          <input key={key} type="hidden" name={key} value="1" />
        ) : null,
      )}
      <div className="flex items-center gap-2">
        <label className="nx-field flex min-w-0 flex-1 items-center gap-2 focus-within:border-accent">
          <Search
            size={18}
            className="shrink-0 text-muted-foreground"
            aria-hidden
          />
          <input
            aria-label="Title, company or keyword"
            type="search"
            name="q"
            defaultValue={params.get('q') ?? ''}
            maxLength={120}
            placeholder="Title, company or keyword"
            className="h-11 min-w-0 flex-1 outline-none"
          />
        </label>
        <SubmitSearch />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>
          Remote only ·{' '}
          <Link href="/companies" className="nx-link">
            Explore employers
          </Link>
        </span>
        <select
          className="nx-field"
          name="sort"
          aria-label="Sort"
          defaultValue={params.get('sort') || ''}
        >
          <option value="">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="title">Title A–Z</option>
          <option value="company">Company A–Z</option>
        </select>
      </div>
      <details
        className="rounded-lg border px-3"
        open={[
          'category',
          'country',
          'location',
          'employment_type',
          'level',
          'annual',
          'verified',
          'usd',
          'fresh',
        ].some((k) => params.get(k))}
      >
        <summary className="py-3 text-sm font-medium">
          Filters · Location, date, pay and more
        </summary>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <select
            className="nx-field"
            name="category"
            aria-label="Category"
            defaultValue={params.get('category') ?? ''}
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.title}
              </option>
            ))}
          </select>
          <select
            className="nx-field"
            name="employment_type"
            aria-label="Employment type"
            defaultValue={params.get('employment_type') ?? ''}
          >
            <option value="">All job types</option>
            {[
              'Full time',
              'Part time',
              'Contract',
              'Freelance',
              'Consultant',
              'Temporary',
              'Internship',
            ].map((t) => (
              <option key={t} value={t.toLowerCase().replace(' ', '_')}>
                {t}
              </option>
            ))}
          </select>
          <select
            className="nx-field"
            name="fresh"
            aria-label="Date posted"
            defaultValue={params.get('fresh') ?? ''}
          >
            <option value="">Any posting date</option>
            <option value="1">Last 24 hours</option>
            {[3, 7, 30].map((d) => (
              <option key={d} value={d}>
                Last {d} days
              </option>
            ))}
          </select>
          <input
            className="nx-field"
            aria-label="Listed country"
            name="country"
            placeholder="Exact listed country"
            maxLength={80}
            defaultValue={params.get('country') || ''}
          />
          <input
            className="nx-field"
            aria-label="Location"
            name="location"
            placeholder="Location contains…"
            maxLength={80}
            defaultValue={params.get('location') || ''}
          />
          <select
            className="nx-field"
            name="level"
            aria-label="Level in title"
            defaultValue={params.get('level') || ''}
          >
            <option value="">Any level in title</option>
            {levels.map((l) => (
              <option key={l} value={l}>
                {l} in title
              </option>
            ))}
          </select>
          <input
            className="nx-field"
            name="annual"
            aria-label="Minimum annual USD"
            placeholder="Minimum annual USD"
            type="number"
            min="1"
            max="10000000"
            defaultValue={params.get('annual') || ''}
          />
          <p className="text-xs text-muted-foreground sm:col-span-2">
            Country matches the listed country exactly, not work authorization.
            Annual minimum uses disclosed USD salary floors only.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 text-sm">
          {['usd', 'verified'].map((k) => (
            <label
              key={k}
              className="flex min-h-11 cursor-pointer items-center gap-2"
            >
              <input
                type="checkbox"
                name={k}
                value="1"
                defaultChecked={params.get(k) === '1'}
                className="size-4 accent-accent"
              />
              {k === 'usd' ? 'USD listed' : 'Nexa Intelligence only'}
            </label>
          ))}
          <SubmitSearch />
        </div>
      </details>
      <div className="flex">
        <Link className="nx-link ml-auto" href="/jobs">
          Clear all
        </Link>
      </div>
    </Form>
  )
}
