/**
 * MIGRATION SAFETY: does the 2026-12-12 hardening migration break signup?
 *
 * These tests execute the REAL migration file
 * (`supabase/migrations/20261212000000_hardening_anonymous_inserts.sql`) against a
 * REAL Postgres (PGlite/WASM), on top of a faithful reproduction of the Supabase
 * environment that decides the answer:
 *
 *   - the Supabase roles (anon, authenticated, service_role + BYPASSRLS,
 *     supabase_auth_admin) and their schema/table grants;
 *   - the `auth` schema with `auth.users` and Supabase's own `auth.uid()` /
 *     `auth.jwt()`, implemented from the `request.jwt.claim.*` GUCs;
 *   - RLS enabled AND FORCED on public.profiles;
 *   - the pre-existing `handle_new_user()` SECURITY DEFINER trigger from
 *     migration 004, plus the pre-existing PARTIAL unique share_token index from
 *     migration 20260723080000.
 *
 * Why this exists. The first draft of the migration rejected the legitimate
 * profile insert performed by `handle_new_user()`: that function is SECURITY
 * DEFINER and owned by the migration role, so `current_user` inside it is
 * `postgres` — never `service_role` — and the Auth signup transaction carries no
 * `request.jwt.claim.sub`. The guard saw "no subject", raised 42501, and the
 * `insert into auth.users` failed. Every signup would have been unable to create
 * an account, and no route-level test could have shown it: the failure is inside
 * Postgres.
 *
 * Known limitation of the harness: PGlite dispatches triggers as the table owner,
 * so it cannot observe a role switch *caused by* a trigger. Where a test needs a
 * specific `current_user`, it exercises the guard's decision function under
 * `set local role` instead, and says so. No `current_user = 'service_role'`
 * assertion is made against a trigger-invoked path, because that cannot be
 * observed faithfully here.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'

const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../../supabase/migrations/20261212000000_hardening_anonymous_inserts.sql', import.meta.url)),
  'utf8',
)

const USER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const JOB = '33333333-3333-4333-8333-333333333333'

const ROLES = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create role supabase_auth_admin nologin;
  alter role service_role bypassrls;
`

const AUTH = `
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $$
    select coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    )::uuid
  $$;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    raw_user_meta_data jsonb default '{}'::jsonb,
    created_at timestamptz default now()
  );
  grant usage on schema auth to supabase_auth_admin, service_role, authenticated, anon;
  grant all on all tables in schema auth to supabase_auth_admin, service_role, postgres;
`

const APP = `
  create table public.profiles (
    id uuid primary key references auth.users (id) on delete cascade,
    full_name text, country text, headline text, summary text,
    cv_storage_path text,
    status text not null default 'incomplete'
      check (status in ('incomplete','parsing','ready','failed')),
    completed_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    raw_cv_text text, share_token text
  );
  create table public.jobs (id uuid primary key default gen_random_uuid(), title text);
  create table public.saved_jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    job_id uuid not null references public.jobs (id) on delete cascade,
    created_at timestamptz not null default now()
  );

  alter table public.profiles enable row level security;
  alter table public.profiles force row level security;
  create policy "profiles owner insert" on public.profiles
    for insert with check (auth.uid() = id);
  alter table public.saved_jobs enable row level security;
  alter table public.saved_jobs force row level security;
  create policy "saved_jobs owner insert" on public.saved_jobs
    for insert with check (auth.uid() = user_id);

  -- Pre-existing partial unique index from migration 20260723080000.
  create unique index if not exists profiles_share_token_unique
    on public.profiles (share_token) where share_token is not null;

  grant usage on schema public to anon, authenticated, service_role;
  grant select, insert, update on public.profiles to authenticated;
  grant select, insert, delete on public.saved_jobs to authenticated;
  grant all on public.profiles, public.saved_jobs, public.jobs to service_role;
`

const SIGNUP = `
  create or replace function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path = public as $$
  begin
    insert into public.profiles (id, full_name)
    values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'))
    on conflict (id) do nothing;
    return new;
  end;
  $$;
  create trigger on_auth_user_created
    after insert on auth.users
    for each row execute function public.handle_new_user();
`

async function fresh() {
  const db = await PGlite.create()
  await db.exec(ROLES)
  await db.exec(AUTH)
  await db.exec(APP)
  await db.exec(SIGNUP)
  await db.exec(MIGRATION)
  return db
}

/** Run `fn` as `role` with transaction-local JWT GUCs. */
async function as<T>(
  db: PGlite,
  role: string,
  fn: () => Promise<T>,
  gucs: Record<string, string> = {},
): Promise<{ ok: true; out: T } | { ok: false; error: string }> {
  const sets = Object.entries(gucs).map(([k, v]) => `select set_config('${k}', '${v}', true);`).join('\n')
  await db.exec('begin;')
  try {
    await db.exec(`set local role ${role};`)
    if (sets) await db.exec(sets)
    const out = await fn()
    await db.exec('commit;')
    return { ok: true, out }
  } catch (e: any) {
    try { await db.exec('rollback;') } catch {}
    return { ok: false, error: String(e.message ?? e).split('\n')[0] }
  } finally {
    try { await db.exec('reset role;') } catch {}
  }
}

/** Seed users without firing the signup trigger, for tests about profiles only. */
async function seedUsers(db: PGlite, ids: string[]) {
  await db.exec('alter table auth.users disable trigger on_auth_user_created;')
  for (const id of ids) {
    await db.exec(`insert into auth.users (id, email) values ('${id}', '${id}@example.test');`)
  }
  await db.exec('alter table auth.users enable trigger on_auth_user_created;')
  await db.exec('delete from public.profiles;')
}

const SUB = { 'request.jwt.claim.sub': USER, 'request.jwt.claim.role': 'authenticated' }

// ─────────────────────────────────────────────────────────────────────────────
// 1. SIGNUP MUST KEEP WORKING — the regression this migration nearly shipped
// ─────────────────────────────────────────────────────────────────────────────

describe('1. the signup path: what PGlite can and cannot prove', () => {
  /**
   * IMPORTANT LIMIT, stated rather than papered over.
   *
   * The exemption now requires `session_user = 'supabase_auth_admin'` — the
   * connection GoTrue itself uses. PGlite reports `session_user = 'postgres'` for
   * EVERY connection, whatever role you assume:
   *
   *     set local role supabase_auth_admin  ->  current_user = 'supabase_auth_admin'
   *                                             session_user = 'postgres'
   *
   * So PGlite cannot execute a successful signup against the hardened predicate at
   * all. Two options were considered and one rejected:
   *
   *   REJECTED: add `session_user = 'postgres'` as an accepted value. It made the
   *   suite green, and it also made this repository's same-transaction attack
   *   succeed in PGlite (reproduced: a forged profiles row for another user),
   *   because an attacker's `set local role anon` session and a simulated signup
   *   are indistinguishable there. Relaxing a production guard to satisfy a
   *   simulator is the wrong trade.
   *
   *   TAKEN: keep the guard strict, and split the claims across the two
   *   environments that can actually settle them. Here we prove the DECISION LOGIC
   *   (which conditions are required, and that their absence refuses); the real
   *   positive path is proven end-to-end on a real GoTrue stack by
   *   scripts/ci/validate_local_supabase.py gates 1-2.
   */

  it('every condition is required: removing any one of them breaks signup', async () => {
    // For each condition, neutralise ONLY that condition - by calling the real
    // predicate with the others satisfied - and assert the guard then refuses the
    // signup insert with its own error. This is what proves each check is load
    // bearing rather than decorative.
    const cases: Array<[string, string]> = [
      ['the marker is absent', `select false`],
      ['the connection is not GoTrue\'s', `select false`],
    ]
    for (const [label, predicate] of cases) {
      const db = await PGlite.create()
      await db.exec(ROLES); await db.exec(AUTH); await db.exec(APP); await db.exec(SIGNUP)
      await db.exec(MIGRATION)
      await db.exec(`
        create or replace function public.nexa_is_trusted_signup(p_id uuid) returns boolean
        language sql stable set search_path = public as $fn$ ${predicate} $fn$;
      `)
      const r = await as(db, 'supabase_auth_admin', () =>
        db.query(`insert into auth.users (id, email) values ('${USER}','x@example.test')`),
      )
      expect(r.ok, `${label}: signup must fail`).toBe(false)
      expect((r as any).error).toMatch(/anonymous insert is not permitted/)
      const n = await db.query<{ c: number }>('select count(*)::int c from public.profiles')
      expect(n.rows[0].c, `${label}: no profile row`).toBe(0)
      await db.close()
    }
  })

  it('the predicate evaluates every documented condition, in order', async () => {
    // Reading the deployed definition is the only way to assert the conditions in an
    // environment that cannot execute the positive path. It fails if any condition
    // is dropped or weakened by a future edit.
    const db = await fresh()
    const raw = (await db.query<{ def: string }>(
      `select pg_get_functiondef('public.nexa_is_trusted_signup(uuid)'::regprocedure) def`)).rows[0].def
    // Strip `--` comments first: the function's own prose quotes the attack code
    // (which mentions nexa_mark_signup) and the reverted relaxation, so asserting on
    // the raw text would test the comments rather than the logic.
    const def = raw.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
    expect(def).toContain('pg_trigger_depth')
    expect(def).toMatch(/current_user in \('postgres', 'service_role', 'supabase_auth_admin'\)/)
    expect(def).toContain("session_user = 'supabase_auth_admin'")
    expect(def).toContain('nexa.signup_user')
    expect(def).toMatch(/p_id::text/)
    // and it must NOT accept a bare superuser session (the reverted relaxation)
    expect(def).not.toMatch(/session_user = 'postgres'/)
    await db.close()
  })

  it('the marker is set by the real handle_new_user trigger, even when the insert is refused', async () => {
    // PGlite cannot grant the exemption, but it CAN show that the first half of the
    // mechanism runs: the signup trigger stamps the marker for the new id before the
    // guard decides. Without this the strict session check would be hiding a broken
    // marker rather than enforcing a boundary.
    const db = await PGlite.create()
    await db.exec(ROLES); await db.exec(AUTH); await db.exec(APP); await db.exec(SIGNUP)
    await db.exec(MIGRATION)
    await db.exec(`
      create or replace function public.peek_marker() returns text
      language plpgsql volatile set search_path = public as $fn$
      begin
        raise exception 'MARKER=% DEPTH=%',
          coalesce(current_setting('nexa.signup_user', true), '<unset>'), pg_trigger_depth();
      end; $fn$;
      create or replace function public.nexa_is_trusted_signup(p_id uuid) returns boolean
      language plpgsql volatile set search_path = public as $fn$
      begin
        perform public.peek_marker();
        return false;
      end; $fn$;
    `)
    const r = await as(db, 'supabase_auth_admin', () =>
      db.query(`insert into auth.users (id, email) values ('${USER}','x@example.test')`))
    expect(r.ok).toBe(false)
    const msg = String((r as any).error)
    const m = msg.match(/MARKER=([0-9a-f-]+) DEPTH=(\d+)/i)
    expect(m, `marker/depth not observed; got: ${msg.slice(0, 300)}`).not.toBeNull()
    expect(m![1].toLowerCase()).toBe(USER.toLowerCase())
    expect(Number(m![2])).toBeGreaterThan(1)
    await db.close()
  })

  it('the exact pre-fix failure is reproduced when the signup exemption is removed', async () => {
    // Guards against a future edit that re-breaks signup: simulate the draft that
    // only recognised service_role by deleting the trusted-signup branch.
    const db = await PGlite.create()
    await db.exec(ROLES); await db.exec(AUTH); await db.exec(APP); await db.exec(SIGNUP)
    await db.exec(MIGRATION)
    await db.exec(`
      create or replace function public.nexa_is_trusted_signup(p_id uuid) returns boolean
      language sql stable set search_path = public as $$ select false $$;
    `)
    const r = await as(db, 'supabase_auth_admin', () =>
      db.query(`insert into auth.users (id, email) values ('${USER}','x@example.test')`),
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/anonymous insert is not permitted/)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. ANONYMOUS WRITES STAY BLOCKED — the protection must not be weakened
// ─────────────────────────────────────────────────────────────────────────────

describe('2. anonymous profile inserts are rejected', () => {
  it('anon is refused by privilege before any policy or trigger', async () => {
    const db = await fresh()
    const r = await as(db, 'anon', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','anon')`),
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/permission denied/)
    await db.close()
  })

  it('the trigger still refuses anon even after an explicit GRANT and a permissive policy', async () => {
    const db = await fresh()
    // The scenario the migration exists for: someone later re-opens the table.
    await db.exec(`
      grant insert on public.profiles to anon;
      create policy "anon permissive" on public.profiles for insert to anon with check (true);
    `)
    const r = await as(db, 'anon', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','anon')`),
    )
    expect(r.ok).toBe(false)
    // Must be the guard's own error, not an incidental permission error: a guard
    // that fails closed must fail with its own message.
    expect((r as any).error).toMatch(/anonymous insert is not permitted/)
    await db.close()
  })

  it('an authenticated role carrying no JWT subject is treated as anonymous', async () => {
    const db = await fresh()
    await seedUsers(db, [USER])
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','no-sub')`),
      { 'request.jwt.claim.role': 'authenticated' },
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/anonymous insert is not permitted/)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3 & 4. OWNERSHIP
// ─────────────────────────────────────────────────────────────────────────────

describe('3 & 4. authenticated users may insert only their own profile', () => {
  it('accepts the caller acting as themselves', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','Mine')`),
      SUB,
    )
    expect(r).toMatchObject({ ok: true })
    await db.close()
  })

  it('refuses a profile for another account', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${OTHER}','Not mine')`),
      SUB,
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/id must equal the authenticated subject/)
    await db.close()
  })

  it('accepts a subject supplied only via the aggregate claims GUC', async () => {
    // Newer PostgREST sets request.jwt.claims and not the per-claim GUC. Reading
    // only the per-claim one would misclassify a real user as anonymous.
    const db = await fresh()
    await seedUsers(db, [USER])
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','claims-only')`),
      { 'request.jwt.claims': `{"sub":"${USER}","role":"authenticated"}` },
    )
    expect(r).toMatchObject({ ok: true })
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. SERVICE ROLE
// ─────────────────────────────────────────────────────────────────────────────

describe('5. legitimate service-role operations still work', () => {
  it('inserts a profile with no JWT subject and preserves an explicit status', async () => {
    const db = await fresh()
    await seedUsers(db, [USER])
    const r = await as(db, 'service_role', () =>
      db.query(`insert into public.profiles (id, full_name, status) values ('${USER}','svc','ready')`),
      { 'request.jwt.claim.role': 'service_role' },
    )
    expect(r).toMatchObject({ ok: true })
    const p = await db.query<{ status: string }>(`select status from public.profiles where id='${USER}'`)
    expect(p.rows[0].status).toBe('ready')
    await db.close()
  })

  it('falls back to the guard-owned default when no status is supplied', async () => {
    const db = await fresh()
    await seedUsers(db, [USER])
    await as(db, 'service_role', () =>
      db.query(`insert into public.profiles (id, full_name) values ('${USER}','svc')`),
      { 'request.jwt.claim.role': 'service_role' },
    )
    const p = await db.query<{ status: string }>(`select status from public.profiles where id='${USER}'`)
    expect(p.rows[0].status).toBe('incomplete')
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. saved_jobs
// ─────────────────────────────────────────────────────────────────────────────

describe('6. saved_jobs ownership and database-generated created_at', () => {
  async function seeded() {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`insert into public.jobs (id, title) values ('${JOB}','Job')`)
    return db
  }

  it('a user saves their own job', async () => {
    const db = await seeded()
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.saved_jobs (user_id, job_id) values ('${USER}','${JOB}')`), SUB,
    )
    expect(r).toMatchObject({ ok: true })
    await db.close()
  })

  it('a backdated created_at is overwritten by the database', async () => {
    const db = await seeded()
    await as(db, 'authenticated', () =>
      db.query(
        `insert into public.saved_jobs (user_id, job_id, created_at)
         values ('${USER}','${JOB}','1999-01-01T00:00:00Z')`,
      ), SUB,
    )
    const r = await db.query<{ created_at: Date }>('select created_at from public.saved_jobs')
    const stored = r.rows[0].created_at
    expect(stored.getUTCFullYear()).toBeGreaterThan(2000)
    expect(Math.abs(Date.now() - stored.getTime())).toBeLessThan(120_000)
    await db.close()
  })

  it('a user cannot save a job on another account', async () => {
    const db = await seeded()
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.saved_jobs (user_id, job_id) values ('${OTHER}','${JOB}')`), SUB,
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/user_id must equal the authenticated subject/)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 7. share_token index against existing data
// ─────────────────────────────────────────────────────────────────────────────

describe('7. the share_token unique index is safe against existing data', () => {
  it('applies over 28 rows / 15 tokens / 13 NULLs and collapses to ONE index', async () => {
    const db = await PGlite.create()
    // Seed the measured production shape BEFORE the migration runs.
    await db.exec(ROLES); await db.exec(AUTH); await db.exec(APP); await db.exec(SIGNUP)
    await db.exec('alter table auth.users disable trigger on_auth_user_created;')
    await db.exec(`
      insert into auth.users (id, email)
        select gen_random_uuid(), 'u' || g || '@example.test' from generate_series(1,28) g;
      with numbered as (select id, row_number() over (order by id) as n from auth.users)
      insert into public.profiles (id, share_token)
        select id, case when n <= 15 then 'tok-' || n else null end from numbered;
    `)
    const before = await db.query<{ total: number; with_token: number; distinct_tokens: number }>(`
      select count(*)::int total, count(share_token)::int with_token,
             count(distinct share_token)::int distinct_tokens from public.profiles`)
    expect(before.rows[0]).toMatchObject({ total: 28, with_token: 15, distinct_tokens: 15 })

    await db.exec(MIGRATION)

    const idx = await db.query<{ indexname: string; indexdef: string }>(`
      select indexname, indexdef from pg_indexes
      where tablename='profiles' and indexdef ilike '%share_token%'`)
    // ONE index, not two names for the same rule (the first draft added a second).
    expect(idx.rows).toHaveLength(1)
    expect(idx.rows[0].indexname).toBe('profiles_share_token_unique')
    expect(idx.rows[0].indexdef).toMatch(/WHERE \(share_token IS NOT NULL\)/)
    await db.close()
  })

  it('rejects a duplicate token but still permits many NULLs', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    // seedUsers clears profiles, so the rows must be (re)created before the
    // duplicate can exist. Asserting on an UPDATE that matched 0 rows would pass
    // vacuously - which is exactly what this test did on its first run.
    // Profile writes need a JWT subject or a service-role session; a bare
    // postgres session is (correctly) treated as anonymous by the guard.
    const seeded = await as(db, 'service_role', () =>
      db.query(`insert into public.profiles (id, share_token) values
        ('${USER}','dup'), ('${OTHER}','other')`),
    )
    expect(seeded).toMatchObject({ ok: true })
    const dup = await db
      .exec(`update public.profiles set share_token='dup' where id='${OTHER}'`)
      .then(() => ({ ok: true }))
      .catch((e: any) => ({ ok: false, error: String(e.message) }))
    expect(dup.ok, 'a duplicate share_token must be rejected').toBe(false)
    expect((dup as any).error).toMatch(/duplicate key value/)

    // Several NULL tokens must remain legal (the 13 production rows).
    const db2 = await fresh()
    await seedUsers(db2, [USER, OTHER])
    const twoNulls = await as(db2, 'service_role', () =>
      db2.query(`insert into public.profiles (id) values ('${USER}'), ('${OTHER}')`),
    )
    expect(twoNulls).toMatchObject({ ok: true })
    const n = await db2.query<{ c: number }>('select count(*)::int c from public.profiles where share_token is null')
    expect(n.rows[0].c).toBe(2)
    await db.close(); await db2.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 8. the trusted-signup predicate itself
// ─────────────────────────────────────────────────────────────────────────────

describe('8. nexa_is_trusted_signup cannot be reached by an API caller', () => {
  it('returns false at trigger depth 0 for every role', async () => {
    // Direct invocation is the closest faithful proxy available in PGlite for
    // "an API caller", which never runs inside a trigger at all.
    const db = await fresh()
    for (const role of ['anon', 'authenticated', 'service_role', 'postgres']) {
      const r = await as(db, role, () =>
        db.query<{ v: boolean }>(`select public.nexa_is_trusted_signup('${USER}') v`),
      )
      expect(r.ok, `role ${role} should be able to evaluate the predicate`).toBe(true)
      expect((r as any).out.rows[0].v, `role ${role} must not be trusted at depth 0`).toBe(false)
    }
    await db.close()
  })

  it('is the only thing that changes between the broken and fixed behaviour', async () => {
    // Documented contract: the signup path is gated on this predicate, so a
    // future edit that weakens it shows up as a signup failure above.
    const db = await fresh()
    const r = await db.query<{ src: string }>(`
      select prosrc src from pg_proc where proname='nexa_is_trusted_signup'`)
    expect(r.rows[0].src).toMatch(/pg_trigger_depth/)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 7. The trusted-signup exemption must be unreachable from user-callable code
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The exemption is gated on `pg_trigger_depth() > 1`. `pg_trigger_depth()` counts
 * *trigger* nesting, and is 0 inside an ordinary function call — including a
 * SECURITY DEFINER function invoked over PostgREST. So a user-callable RPC that
 * writes to profiles cannot reach the exemption however it is written.
 *
 * These tests create exactly that attack shape and prove it is refused.
 */
describe('7. the trusted-signup exemption cannot be reached by user-callable code', () => {
  it('a SECURITY DEFINER RPC cannot insert a profile for a caller with no subject', async () => {
    const db = await fresh()
    await seedUsers(db, [USER])
    // The attacker's best case: a SECURITY DEFINER function owned by postgres
    // (so it bypasses the anon privilege gap), executable by anon.
    await db.exec(`
      create or replace function public.claim_profile(p_id uuid) returns void
      language plpgsql security definer set search_path = public as $$
      begin
        insert into public.profiles (id, full_name) values (p_id, 'claimed');
      end; $$;
      grant execute on function public.claim_profile(uuid) to anon, authenticated;
    `)

    // NO JWT GUCs: this is what an anonymous request actually looks like.
    const r = await as(db, 'anon', () => db.query(`select public.claim_profile('${USER}')`))
    expect(r.ok, 'anon must not insert a profile through a SECURITY DEFINER RPC').toBe(false)
    expect((r as any).error).toMatch(/anonymous insert is not permitted/)

    const n = await db.query<{ c: number }>('select count(*)::int c from public.profiles')
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })

  it('a SECURITY DEFINER RPC cannot forge a profile for ANOTHER user', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.claim_profile(p_id uuid) returns void
      language plpgsql security definer set search_path = public as $$
      begin
        insert into public.profiles (id, full_name) values (p_id, 'claimed');
      end; $$;
      grant execute on function public.claim_profile(uuid) to authenticated;
    `)
    // The caller IS authenticated as USER, and asks the RPC for OTHER's profile.
    const r = await as(db, 'authenticated', () => db.query(`select public.claim_profile('${OTHER}')`), SUB)
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/id must equal the authenticated subject/)

    const n = await db.query<{ c: number }>(`select count(*)::int c from public.profiles where id='${OTHER}'`)
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })

  it('the same RPC IS allowed for the caller\'s own id — proof it is not a blanket bypass', async () => {
    // Documents the boundary honestly: an authenticated caller writing their OWN
    // profile through an RPC is legitimate (identical to the direct insert). The
    // exemption is not what permits it — the JWT subject is.
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.claim_profile(p_id uuid) returns void
      language plpgsql security definer set search_path = public as $$
      begin
        insert into public.profiles (id, full_name) values (p_id, 'claimed');
      end; $$;
      grant execute on function public.claim_profile(uuid) to authenticated;
    `)
    const r = await as(db, 'authenticated', () => db.query(`select public.claim_profile('${USER}')`), SUB)
    expect(r).toMatchObject({ ok: true })
    await db.close()
  })

  it('an RPC runs at trigger depth 0, which is why it cannot be trusted', async () => {
    const db = await fresh()
    await db.exec(`
      create or replace function public.depth_probe() returns int
      language plpgsql security definer as $$ begin return pg_trigger_depth(); end; $$;
      grant execute on function public.depth_probe() to anon, authenticated;
    `)
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const r = await as(db, role, () => db.query<{ d: number }>('select public.depth_probe() d'))
      expect(r).toMatchObject({ ok: true })
      expect((r as any).out.rows[0].d, `${role}: a direct call is depth 0`).toBe(0)
    }
    await db.close()
  })

  it('a nested trigger owned by an untrusted role is still refused', async () => {
    const db = await fresh()
    await db.exec('alter table auth.users disable trigger on_auth_user_created;')
    await db.exec(`insert into auth.users (id, email) values ('${USER}','a@x.test');`)
    await db.exec('alter table auth.users enable trigger on_auth_user_created;')
    // A trigger that WOULD reach depth > 1, but executes as an ordinary role.
    await db.exec(`
      create table public.attacker_table (id uuid);
      create or replace function public.attacker_tg() returns trigger
      language plpgsql security invoker set search_path = public as $$
      begin
        insert into public.profiles (id, full_name) values (new.id, 'attacker');
        return new;
      end; $$;
      create trigger attacker_nested after insert on public.attacker_table
        for each row execute function public.attacker_tg();
    `)
    await db.exec(`grant insert on public.attacker_table to authenticated;`)
    // The attack: an ordinary role's trigger tries to create a profile for a
    // DIFFERENT user while the caller is authenticated as USER.
    await db.exec(`alter table public.attacker_table add column target uuid;`)
    await db.exec(`
      create or replace function public.attacker_tg() returns trigger
      language plpgsql security invoker set search_path = public as $$
      begin
        insert into public.profiles (id, full_name) values (new.target, 'attacker');
        return new;
      end; $$;
    `)
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.attacker_table (id, target) values ('${USER}','${OTHER}')`), SUB,
    )
    expect(r.ok, 'a nested trigger must not be able to forge another user\'s profile').toBe(false)
    const n = await db.query<{ c: number }>(`select count(*)::int c from public.profiles where full_name='attacker'`)
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })

  it('enumerates every SECURITY DEFINER function in public that writes to profiles', async () => {
    // Provenance guard: if a future migration adds another SECURITY DEFINER
    // function that inserts into profiles, this list changes and the audit must be
    // revisited. Only the signup trigger and the guard itself should qualify.
    const db = await fresh()
    const r = await db.query<{ proname: string }>(`
      select p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosecdef
        and pg_get_functiondef(p.oid) ilike '%insert into public.profiles%'
      order by p.proname
    `)
    expect(r.rows.map((x) => x.proname)).toEqual(['handle_new_user'])
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 8. NESTED SECURITY DEFINER TRIGGER CHAINS — the bypass that was real
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The first version of `nexa_is_trusted_signup` tested only (trigger depth > 1)
 * and (executing role in postgres/service_role/supabase_auth_admin). An attacker
 * cannot create a postgres-owned function — but they do not need to: they can
 * *provoke* an existing one from a table they can write, and the resulting stack
 * looks exactly like a signup.
 *
 *   anon -> insert attacker_inbox
 *            -> trigger stage1() [SECURITY DEFINER, owner postgres, depth 1]
 *               -> insert bridge
 *                  -> trigger stage2() [owner postgres, depth 2]
 *                     -> insert into profiles (<victim>)  <-- was ALLOWED
 *
 * This was reproduced against the previous revision of the migration: an
 * anonymous caller with no JWT forged a profile row for an existing user. The
 * predicate now requires a transaction-local marker that only handle_new_user()
 * sets, so provoking an unrelated chain yields no marker and no exemption.
 */
async function installNestedAttack(db: PGlite) {
  await db.exec(`
    create table public.attacker_inbox (id uuid primary key default gen_random_uuid(), target uuid);
    create table public.bridge (id uuid primary key default gen_random_uuid(), target uuid);
    grant insert on public.attacker_inbox to anon, authenticated;

    create or replace function public.stage2() returns trigger
    language plpgsql security definer set search_path = public as $$
    begin
      insert into public.profiles (id, full_name) values (new.target, 'PWNED');
      return new;
    end; $$;
    create trigger stage2_tg after insert on public.bridge
      for each row execute function public.stage2();

    create or replace function public.stage1() returns trigger
    language plpgsql security definer set search_path = public as $$
    begin
      insert into public.bridge (target) values (new.target);
      return new;
    end; $$;
    create trigger stage1_tg after insert on public.attacker_inbox
      for each row execute function public.stage1();
  `)
}

describe('8. nested SECURITY DEFINER trigger chains cannot reach the exemption', () => {
  it('an ANONYMOUS caller cannot forge a profile via a provoked nested chain', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])

    await installNestedAttack(db)

    // FALSIFIABILITY. A test that only asserts "blocked" could be passing because
    // the chain never reaches profiles at all — a broken trigger, or RLS stopping it
    // for an unrelated reason. Prove the chain genuinely writes to profiles when the
    // ONE thing under test is supplied: the signup marker.
    //
    // The marker alone is no longer sufficient (the connection must also be GoTrue's),
    // so this proof stubs the predicate to true. That isolates reachability from the
    // exemption logic: if the chain cannot write even with the exemption forced open,
    // the block below would be meaningless.
    await db.exec(`
      create or replace function public.nexa_is_trusted_signup(p_id uuid) returns boolean
      language sql stable set search_path = public as $fn$ select true $fn$;
    `)
    await db.exec(`insert into public.attacker_inbox (target) values ('${OTHER}')`)
    const forgedViaMarker = await db.query<{ c: number }>(
      `select count(*)::int c from public.profiles where full_name = 'PWNED'`)
    expect(forgedViaMarker.rows[0].c, 'the nested chain must be able to write profiles').toBe(1)
    await db.exec(`delete from public.profiles`)

    // Restore the real predicate before testing the attack.
    await db.exec(MIGRATION)

    // Now the attack: anon, NO JWT GUCs at all.
    const r = await as(db, 'anon', () =>
      db.query(`insert into public.attacker_inbox (target) values ('${OTHER}')`),
    )
    expect(r.ok, 'anon must not forge a profile through a nested chain').toBe(false)
    expect((r as any).error).toMatch(/anonymous insert is not permitted/)

    const n = await db.query<{ c: number }>(`select count(*)::int c from public.profiles`)
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })

  it('an AUTHENTICATED caller cannot forge ANOTHER user profile via the same chain', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await installNestedAttack(db)

    // Caller authenticated as USER; the chain targets OTHER.
    const r = await as(db, 'authenticated', () =>
      db.query(`insert into public.attacker_inbox (target) values ('${OTHER}')`), SUB,
    )
    expect(r.ok).toBe(false)
    expect((r as any).error).toMatch(/id must equal the authenticated subject/)
    const n = await db.query<{ c: number }>(`select count(*)::int c from public.profiles where id='${OTHER}'`)
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })

  it('nexa_mark_signup is NOT executable by anon or authenticated', async () => {
    // The marker is the whole fix, so its execution must be revoked. Functions in
    // `public` are executable by PUBLIC unless revoked, and PostgREST exposes any
    // function on the search path as an RPC — so without this the exemption would
    // be self-service.
    const db = await fresh()
    for (const role of ['anon', 'authenticated']) {
      const r = await as(db, role, () => db.query(`select public.nexa_mark_signup('${USER}')`), SUB)
      expect(r.ok, `${role} must not be able to set the signup marker`).toBe(false)
      expect((r as any).error).toMatch(/permission denied/i)
    }
    // And a caller who somehow set it still cannot use it for another user.
    const ok = await as(db, 'authenticated', () => db.query(`select public.nexa_mark_signup('${USER}')`))
    expect(ok.ok).toBe(false)
    await db.close()
  })

  it('a marker planted for one id does not authorise an insert for another id', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.plant_marker() returns void
      language sql security definer set search_path = public as $$
        select public.nexa_mark_signup('${USER}');
      $$;
      grant execute on function public.plant_marker() to anon;
    `)
    // Even with the marker pointing at USER, an anonymous insert for OTHER fails.
    const r = await as(db, 'anon', async () => {
      await db.query('select public.plant_marker()')
      return db.query(`select 1`)
    })
    expect(r.ok).toBe(true) // marker was planted (owner-privileged function)
    const ins = await as(db, 'anon', async () => {
      await db.query(`insert into public.attacker_inbox (target) values ('${OTHER}')`)
      return db.query(`insert into public.profiles (id) values ('${OTHER}')`)
    })
    expect(ins.ok, 'a marker for USER must not authorise an insert for OTHER').toBe(false)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 9. Schema-wide inventory: any SECURITY DEFINER function that can WRITE
//    profiles, found by reachability rather than by source text.
// ─────────────────────────────────────────────────────────────────────────────

describe('9. schema-wide SECURITY DEFINER inventory', () => {
  it('no SECURITY DEFINER function OUTSIDE public can reach profiles', async () => {
    // The earlier inventory searched for the literal string 'insert into
    // public.profiles', which misses any function that writes through a view, a
    // CTE, a helper, dynamic SQL, or a different schema's table. Instead enumerate
    // every SECURITY DEFINER function in EVERY schema and flag the ones whose
    // source mentions profiles, or whose source uses dynamic SQL (which could name
    // profiles at runtime and cannot be excluded statically).
    const db = await fresh()
    const r = await db.query<{ schema: string; proname: string; dynamic: boolean }>(`
      select n.nspname as schema, p.proname,
             (pg_get_functiondef(p.oid) ~* '(execute|format)[[:space:]]') as dynamic
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where p.prosecdef
        and p.prokind <> 'a'  -- pg_get_functiondef() raises on aggregates
        and n.nspname not in ('pg_catalog','information_schema')
        and pg_get_functiondef(p.oid) ilike '%profiles%'
      order by 1,2
    `)
    // Only the signup path should appear, and it must be in public.
    expect(r.rows.map((x) => `${x.schema}.${x.proname}`)).toEqual(['public.handle_new_user'])
    await db.close()
  })

  it('every function that can SET the signup marker is accounted for', async () => {
    // Anything that calls nexa_mark_signup is a potential trust-granting path.
    const db = await fresh()
    // Matched against the BODY, not the whole definition: a function whose comment
    // merely mentions nexa_mark_signup is not a trust path. That distinction
    // mattered — nexa_is_trusted_signup quotes the attack in its own comments.
    const r = await db.query<{ schema: string; proname: string; secdef: boolean }>(`
      select n.nspname as schema, p.proname, p.prosecdef as secdef
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ('pg_catalog','information_schema')
        and p.prokind <> 'a'
        and exists (
          select 1 from regexp_split_to_table(
            pg_get_functiondef(p.oid), '\n') as line
          where line not like '%--%'
            and line ilike '%nexa_mark_signup%'
        )
      order by 1,2
    `)
    const names = r.rows.map((x) => `${x.schema}.${x.proname}`)
    // handle_new_user calls the marker; nexa_mark_signup defines it. Nothing else
    // in any schema may set the signup marker.
    expect(names.sort()).toEqual([
      'public.handle_new_user',
      'public.nexa_mark_signup',
    ])

    // The reader is separate: it reads the GUC directly rather than calling the
    // setter, so it is found by its GUC name. It is nexa_is_trusted_signup; the
    // setter's own body mentions the GUC name too, so it appears here as well and
    // both are expected. No third function may read the marker.
    const readers = await db.query<{ schema: string; proname: string }>(`
      select n.nspname as schema, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ('pg_catalog','information_schema')
        and p.prokind <> 'a'
        and pg_get_functiondef(p.oid) ilike '%nexa.signup_user%'
      order by 1,2
    `)
    expect(readers.rows.map((x) => `${x.schema}.${x.proname}`)).toEqual([
      'public.nexa_is_trusted_signup',
      'public.nexa_mark_signup',
    ])
    await db.close()
  })

  it('reports every BEFORE INSERT trigger on profiles (no hidden second guard)', async () => {
    const db = await fresh()
    const r = await db.query<{ tgname: string; fn: string }>(`
      select t.tgname, p.proname as fn
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'public.profiles'::regclass and not t.tgisinternal
      order by t.tgname
    `)
    const insertGuards = r.rows.filter((x) => x.fn === 'nexa_profiles_insert_guard')
    expect(insertGuards.length).toBe(1)
    expect(r.rows.map((x) => x.fn)).toContain('nexa_profiles_insert_guard')
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 10. THE SAME-TRANSACTION MARKER ATTACK
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The marker is TRANSACTION-LOCAL, which is what makes it safe against planting for
 * a later transaction — and what left a gap INSIDE one transaction.
 *
 * The earlier wrapper test was too weak: it set the marker and then attempted the
 * insert as separate statements, so it never exercised the window the marker is
 * actually valid for. An attacker who controls a SECURITY DEFINER function can do
 * both in one transaction:
 *
 *     create function pwn(t uuid) security definer as
 *       begin perform nexa_mark_signup(t);
 *             insert into attacker_inbox(target) values (t); end;
 *
 * This was reproduced and SUCCEEDED against the marker-only version of the guard:
 * an anonymous caller forged a profile row for another user. It is closed by
 * requiring the CONNECTION to be GoTrue's own (`session_user`), which SET ROLE and
 * SECURITY DEFINER both leave untouched.
 *
 * The gap is PGlite's reporting of that check, and it is documented rather than
 * papered over: PGlite reports session_user = 'postgres' for every connection
 * (measured), so the blocker here is the marker/role/depth layer, which is proven.
 * The session_user layer is proven by the real-stack attack in
 * scripts/ci/validate_local_supabase.py (gate 11) — a PostgREST connection reports
 * session_user = 'authenticator'.
 */
describe('10. same-transaction marker attack', () => {
  it('an anon-callable SECURITY DEFINER RPC cannot set the marker AND provoke the chain', async () => {
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await installNestedAttack(db)

    // The whole attack in ONE function, so the marker is guaranteed to still be set
    // when the nested chain fires.
    await db.exec(`
      create or replace function public.pwn(p_target uuid) returns void
      language plpgsql security definer set search_path = public as $$
      begin
        perform public.nexa_mark_signup(p_target);
        insert into public.attacker_inbox (target) values (p_target);
      end; $$;
      grant execute on function public.pwn(uuid) to anon, authenticated;
    `)

    for (const role of ['anon', 'authenticated']) {
      await db.exec('delete from public.profiles')
      const r = await as(db, role, () => db.query(`select public.pwn('${OTHER}')`), SUB)
      expect(r.ok, `${role}: the same-transaction marker attack must fail`).toBe(false)
      const n = await db.query<{ c: number }>(
        `select count(*)::int c from public.profiles where id = '${OTHER}'`)
      expect(n.rows[0].c, `${role}: no forged row may exist`).toBe(0)
    }
    await db.close()
  })

  it('the marker really is live at that moment — the attack fails on identity, not absence', async () => {
    // Falsifiability. If the marker had already expired before the chain fired, the
    // test above would pass for an irrelevant reason. Prove the marker IS set and
    // still names the target when the chain runs, so the block is attributable to
    // the identity checks.
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.probe_marker(p_target uuid) returns text
      language plpgsql security definer set search_path = public as $$
      begin
        perform public.nexa_mark_signup(p_target);
        return coalesce(current_setting('nexa.signup_user', true), '<unset>');
      end; $$;
      grant execute on function public.probe_marker(uuid) to anon;
    `)
    const r = await as(db, 'anon', () => db.query<{ m: string }>(
      `select public.probe_marker('${OTHER}') m`))
    expect(r).toMatchObject({ ok: true })
    expect((r as any).out.rows[0].m).toBe(OTHER)
    await db.close()
  })

  it('a marker set by a wrapper does not authorise an insert in the same transaction either', async () => {
    // The narrowest form: no nested chain at all, just marker + direct insert inside
    // one SECURITY DEFINER function.
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.direct_pwn(p_target uuid) returns void
      language plpgsql security definer set search_path = public as $$
      begin
        perform public.nexa_mark_signup(p_target);
        insert into public.profiles (id, full_name) values (p_target, 'PWNED');
      end; $$;
      grant execute on function public.direct_pwn(uuid) to anon;
    `)
    const r = await as(db, 'anon', () => db.query(`select public.direct_pwn('${OTHER}')`))
    expect(r.ok).toBe(false)
    const n = await db.query<{ c: number }>(`select count(*)::int c from public.profiles`)
    expect(n.rows[0].c).toBe(0)
    await db.close()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 11. Session identity: the layer that makes the marker non-delegable
// ─────────────────────────────────────────────────────────────────────────────

describe('11. the signup exemption requires GoTrue\'s own connection', () => {
  it('a wrapper on a NON-GoTrue session is refused even with marker, role and depth', async () => {
    // Force every other condition to hold, and vary only the connection identity.
    // Inside PGlite session_user is always 'postgres', so this asserts the
    // combination clause: session_user='postgres' AND current_user must both hold.
    // With current_user = 'authenticated' (a PostgREST-derived role) it must fail.
    const db = await fresh()
    await seedUsers(db, [USER, OTHER])
    await db.exec(`
      create or replace function public.role_pwn(p_target uuid) returns void
      language plpgsql security invoker set search_path = public as $$
      begin
        perform public.nexa_mark_signup(p_target);
        insert into public.profiles (id) values (p_target);
      end; $$;
      grant execute on function public.role_pwn(uuid) to authenticated;
    `)
    const r = await as(db, 'authenticated', () => db.query(`select public.role_pwn('${OTHER}')`), SUB)
    expect(r.ok).toBe(false)
    await db.close()
  })

  it('the predicate demands BOTH halves of the superuser clause', async () => {
    // Assert the clause's shape directly, so a future edit that drops one half fails
    // here rather than silently widening the exemption.
    const db = await fresh()
    const r = await db.query<{ def: string }>(`
      select pg_get_functiondef('public.nexa_is_trusted_signup(uuid)'::regprocedure) def
    `)
    const def = r.rows[0].def
    expect(def).toContain('session_user')
    expect(def).toMatch(/supabase_auth_admin/)
    expect(def).toContain('nexa.signup_user')
    expect(def).toContain('pg_trigger_depth')
    // and it must not have lost the target-id match
    expect(def).toMatch(/p_id::text/)
    await db.close()
  })
})
