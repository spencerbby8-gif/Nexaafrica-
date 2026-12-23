import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Merge-safety invariants.
 *
 * PR #78 merges `recovery/nexa-integrated-ea790d0` into the repository default
 * branch `arena/019f4801-freeborn`. Merging is a push to that branch, so every
 * push-triggered integration runs again at that moment. These tests pin the
 * guarantees that make the merge safe:
 *
 *   1. No workflow in this repository can deploy to production, push migrations
 *      to a hosted database, or otherwise mutate production on a merge.
 *   2. Vercel's Git integration cannot create a production deployment from a
 *      push to the default branch (NEXA's hosting target is Cloudflare; the
 *      legacy Vercel project must not be redeployed by a merge).
 *   3. The Cloudflare web workflow deploys the *staging* Worker only, and the
 *      production-environment check remains manual (workflow_dispatch).
 *
 * If any of these break, merging could cause an unapproved production change,
 * which is the exact failure mode this file exists to prevent.
 */

const ROOT = resolve(__dirname, '../..')
const WORKFLOWS = join(ROOT, '.github/workflows')
const BASE_BRANCH = 'arena/019f4801-freeborn'

const workflowFiles = readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
const workflowText = (name: string) => readFileSync(join(WORKFLOWS, name), 'utf8')

/** Commands that would mutate a hosted/production environment. */
const FORBIDDEN_COMMANDS = [
  'cf deploy --mode production',
  'cf deploy --mode=production',
  '--mode production',
  'supabase db push',
  'supabase link',
  'supabase migration up --linked',
  'vercel deploy',
  'vercel --prod',
  'wrangler versions upload',
  'wrangler deploy --env production',
]

describe('merging into the default branch cannot deploy to production', () => {
  it('no workflow issues a production deploy or hosted migration command', () => {
    const offenders: string[] = []
    for (const file of workflowFiles) {
      const text = workflowText(file)
      for (const forbidden of FORBIDDEN_COMMANDS) {
        if (text.includes(forbidden)) offenders.push(`${file}: ${forbidden}`)
      }
      // A bare `cf deploy` without an explicit --mode is ambiguous; require the
      // explicit staging flag wherever cf deploy appears.
      for (const line of text.split('\n')) {
        if (line.trim().startsWith('#')) continue
        if (line.includes('cf deploy') && !line.includes('--mode staging')) {
          offenders.push(`${file}: cf deploy without --mode staging -> ${line.trim()}`)
        }
      }
      // wrangler deploy must always be a dry run in CI.
      for (const line of text.split('\n')) {
        if (/wrangler\s+deploy/.test(line) && !line.includes('--dry-run') && !line.trim().startsWith('#')) {
          offenders.push(`${file}: wrangler deploy without --dry-run -> ${line.trim()}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('the Cloudflare web workflow only ever deploys the staging Worker', () => {
    const text = workflowText('cloudflare-web.yml')
    expect(text).toContain('cf deploy --mode staging')
    expect(text).not.toContain('mode production')
    // The deploy step must be skipped for pull_request events.
    expect(text).toMatch(/if:\s*github\.event_name != 'pull_request'/)
  })

  it('the production environment check stays manual (workflow_dispatch only)', () => {
    const text = workflowText('cloudflare-production-env-check.yml')
    const onBlock = text.split('on:')[1]?.split('permissions:')[0] ?? ''
    expect(onBlock).toContain('workflow_dispatch')
    expect(onBlock).not.toContain('push:')
    expect(onBlock).not.toContain('pull_request:')
  })

  it('the recovery drill does not run on pushes to the default branch', () => {
    const text = workflowText('recovery-drill.yml')
    // recovery-drill runs synthetic-restore checks only; make sure it is not
    // wired to the default branch, where a merge would trigger it needlessly.
    const pushBlock = text.split('push:')[1]?.split('permissions:')[0] ?? ''
    expect(pushBlock).not.toContain(BASE_BRANCH)
  })
})

describe('the legacy Vercel project is not redeployed by a merge', () => {
  const vercel = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8'))

  it('disables Git deployments for the default branch', () => {
    const enabled = vercel.git?.deploymentEnabled
    expect(enabled).toBeTypeOf('object')
    // Vercel evaluates minimatch rules; an unspecified branch defaults to true,
    // so the default branch must be named explicitly.
    expect(enabled[BASE_BRANCH]).toBe(false)
  })

  it('keeps the cron list empty (no scheduled production work)', () => {
    expect(vercel.crons).toEqual([])
  })
})

describe('production Worker is not created by any workflow', () => {
  it('no workflow targets a production Worker name', () => {
    const offenders: string[] = []
    for (const file of workflowFiles) {
      const text = workflowText(file)
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.startsWith('#')) continue
        if (/nexa-web-production/.test(trimmed) && !/warn|echo|description|name:/.test(trimmed)) {
          offenders.push(`${file}: ${trimmed}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
