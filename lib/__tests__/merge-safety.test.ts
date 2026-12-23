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
 *   1. No workflow triggered by a merge (push / pull_request) can deploy to
 *      production, push migrations to a hosted database, or otherwise mutate
 *      production. Production deploys exist, but only in a workflow that is
 *      manual (`workflow_dispatch`), gated by the `Production` GitHub
 *      Environment, and never cancelable mid-flight.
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

/**
 * Commands that must never appear in ANY workflow: they mutate a hosted
 * database or the legacy host directly, with no environment gate in front.
 */
const FORBIDDEN_COMMANDS = [
  'supabase db push',
  'supabase link',
  'supabase migration up --linked',
  'vercel deploy',
  'vercel --prod',
  'wrangler versions upload',
  'wrangler deploy --env production',
]

/** Marks a workflow as able to deploy the production Worker. */
const PRODUCTION_DEPLOY_MARKER = 'cf deploy --mode production'

/** The `on:` block of a workflow file. */
const onBlock = (text: string) => text.split('\non:')[1]?.split('\npermissions:')[0] ?? ''

/** Files that can deploy production. */
const productionDeployers = workflowFiles.filter((f) => workflowText(f).includes(PRODUCTION_DEPLOY_MARKER))

describe('merging into the default branch cannot deploy to production', () => {
  it('no workflow issues a production deploy or hosted migration command', () => {
    const offenders: string[] = []
    for (const file of workflowFiles) {
      const text = workflowText(file)
      for (const forbidden of FORBIDDEN_COMMANDS) {
        if (text.includes(forbidden)) offenders.push(`${file}: ${forbidden}`)
      }
      // A bare `cf deploy` without an explicit --mode is ambiguous; require an
      // explicit --mode that matches the file's declared purpose.
      for (const line of text.split('\n')) {
        if (line.trim().startsWith('#')) continue
        if (line.includes('cf deploy') && !/--mode (staging|production)/.test(line)) {
          offenders.push(`${file}: cf deploy without an explicit --mode -> ${line.trim()}`)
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

describe('production deploys exist but a merge can never trigger one', () => {
  it('exactly one workflow can deploy the production Worker', () => {
    expect(productionDeployers).toEqual(['cloudflare-web-production.yml'])
  })

  it('that workflow is manual-only: no push, no pull_request, no schedule', () => {
    const text = workflowText('cloudflare-web-production.yml')
    const on = onBlock(text)
    expect(on).toContain('workflow_dispatch')
    expect(on).not.toContain('push:')
    expect(on).not.toContain('pull_request:')
    expect(on).not.toContain('schedule:')
  })

  it('that workflow is gated by the Production environment', () => {
    const text = workflowText('cloudflare-web-production.yml')
    expect(text).toMatch(/environment:\s*Production/)
  })

  it('that workflow never cancels a production deploy in flight', () => {
    const text = workflowText('cloudflare-web-production.yml')
    const concurrency = text.split('concurrency:')[1]?.split('permissions:')[0] ?? ''
    expect(concurrency).toContain('cancel-in-progress: false')
  })

  it('that workflow cannot deploy staging by accident', () => {
    const text = workflowText('cloudflare-web-production.yml')
    expect(text).not.toContain('--mode staging')
    expect(text).not.toMatch(/STAGING_[A-Z_]+/)
    // The staging project ref may appear ONLY inside the isolation assertion
    // that fails the build if it is ever found in the production env.
    const stagingRefLines = text
      .split('\n')
      .filter((line) => line.includes('kvqldixbjdtrdfsxbdgz'))
    expect(stagingRefLines.length).toBeLessThanOrEqual(1)
    if (stagingRefLines.length === 1) expect(stagingRefLines[0]).toContain('error')
  })

  it('no other workflow can deploy the production Worker', () => {
    // Read-only lookups (e.g. the environment check reporting whether the
    // Worker exists) are fine. Deploy commands are not.
    const offenders: string[] = []
    for (const file of workflowFiles) {
      if (file === 'cloudflare-web-production.yml') continue
      const text = workflowText(file)
      const mentionsWorker = text.includes('nexa-web-production')
      // Comments that merely describe a deploy are not a deploy.
      const deployLines = text
        .split('\n')
        .filter((line) => !line.trim().startsWith('#') && /(cf deploy|wrangler deploy)/.test(line))
      if (mentionsWorker && deployLines.length > 0) offenders.push(`${file}: names the Worker and can deploy`)
      if (/--mode production/.test(text) || /--env production/.test(text)) {
        offenders.push(`${file}: production deploy flags`)
      }
    }
    expect(offenders).toEqual([])
  })
})
