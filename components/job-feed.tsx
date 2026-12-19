'use client'

import { useEffect, useRef, useState } from 'react'
import { JobCard } from '@/components/job-card'
import { EmptyState } from '@/components/empty-state'
import { useJobFeed } from '@/hooks/useJobFeed'
import type { JobWithAI } from '@/lib/ai/queries'
import type { Job, JobFilters } from '@/lib/types'

interface JobFeedProps {
  sortable?: boolean
  // New props for infinite scroll mode
  initialJobs?: JobWithAI<Job>[]
  initialHasMore?: boolean
  initialCursor?: string | null
  filters?: JobFilters
  // Legacy props for static mode
  jobs?: (Job | JobWithAI<Job>)[]
  empty?: React.ReactNode
  showOpportunityIntelligence?: boolean
}

export function JobFeed({
  sortable = false,
  initialJobs,
  initialCursor,
  initialHasMore,
  filters,
  jobs: staticJobs,
  empty,
  showOpportunityIntelligence = true,
}: JobFeedProps) {
  // Determine if we're in infinite scroll mode or static mode
  const isInfiniteScrollMode = initialJobs !== undefined
  
  const { jobs: infiniteJobs, isLoadingMore, error, hasMore, loadMore } = useJobFeed({
    initialJobs: initialJobs || [],
    initialCursor: initialCursor || null,
    initialHasMore,
    filters,
    pageSize: 20,
  })
  
  const [order,setOrder] = useState('posted')
  const loaded = isInfiniteScrollMode ? infiniteJobs : (staticJobs || [])
  
  const jobs = order === 'posted' ? loaded : [...loaded].sort((a,b) => order === 'company' ? a.company.localeCompare(b.company) : a.title.localeCompare(b.title))
  const observerRef = useRef<IntersectionObserver | null>(null)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  
  // Set up IntersectionObserver for infinite scroll (only in infinite scroll mode)
  useEffect(() => {
    if (!isInfiniteScrollMode) return
    
    if (observerRef.current) {
      observerRef.current.disconnect()
    }
    
    observerRef.current = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !isLoadingMore) {
          loadMore()
        }
      },
      { threshold: 0.1 }
    )
    
    if (loadMoreRef.current) {
      observerRef.current.observe(loadMoreRef.current)
    }
    
    return () => {
      if (observerRef.current) {
        observerRef.current.disconnect()
      }
    }
  }, [isInfiniteScrollMode, hasMore, isLoadingMore, loadMore])
  
  if (jobs.length === 0 && !(isInfiniteScrollMode && hasMore)) {
    return (
      empty ?? (
        <EmptyState
          title="No roles match this view yet."
          body="New roles are added regularly. Try a broader search or browse a related category."
          suggestions={[
            { label: 'All remote jobs', href: '/jobs' },
            { label: 'Open to Africa', href: '/jobs?africa=1' },
            { label: 'Remote engineering', href: '/jobs/engineering/worldwide' },
          ]}
        />
      )
    )
  }
  
  return (
    <div>
      {sortable && <label className="mb-4 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        Sort {hasMore ? `${loaded.length} loaded roles` : 'results'}
        <select className="nx-field" value={order} onChange={e=>setOrder(e.target.value)}>
          <option value="posted">Newest first</option><option value="company">Company A–Z</option><option value="title">Job title A–Z</option>
        </select>
      </label>}
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {jobs.map((job) => {
          const withAI = job as JobWithAI<Job>
          return (
            <li key={job.id} className="min-w-0">
              <JobCard
                job={job}
                aiIntelligence={withAI.aiIntelligence || null}
                showOpportunityIntelligence={showOpportunityIntelligence}
              />
            </li>
          )
        })}
      </ul>
      
      {/* Load more trigger (only in infinite scroll mode) */}
      {isInfiniteScrollMode && hasMore && (
        <div ref={loadMoreRef} className="mt-8 flex justify-center">
          {isLoadingMore && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <div className="h-4 w-4 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground" />
              <span>Loading more jobs...</span>
            </div>
          )}
        </div>
      )}
      
      {/* Error message (only in infinite scroll mode) */}
      {isInfiniteScrollMode && error && (
        <div className="mt-4 rounded-md border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
          {error}
        </div>
      )}
      
      {/* End of list message (only in infinite scroll mode) */}
      {isInfiniteScrollMode && !hasMore && jobs.length > 0 && (
        <div className="mt-8 text-center text-sm text-muted-foreground">
          You&apos;ve reached the end of the job listings.
        </div>
      )}
    </div>
  )
}
