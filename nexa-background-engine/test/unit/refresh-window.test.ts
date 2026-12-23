import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WINDOW_ATTEMPTS,
  REFRESH_SOURCES,
  WEEK_MS,
  recordRefreshEvent,
  refreshInstanceId,
  refreshWindow,
  runRefreshWindow,
  windowRecordCeiling,
} from "../../src/lib/refresh-window";

/**
 * A minimal stand-in for the Cloudflare Workflows binding.
 *
 * It reproduces the two runtime behaviours `createOrGetInstance` depends on:
 *  - `create()` rejects a duplicate id with the `instance.already_exists` code;
 *  - an existing instance reports its real status through `status()`.
 */
class FakeWorkflow {
  instances = new Map<string, string>();

  async create({ id }: { id: string }) {
    if (this.instances.has(id)) {
      const err = new Error(`(instance.already_exists) Workflow instance with id "${id}" already exists`);
      (err as unknown as { code: string }).code = "instance.already_exists";
      throw err;
    }
    this.instances.set(id, "queued");
    return this.handle(id);
  }

  async get(id: string) {
    if (!this.instances.has(id)) throw new Error(`instance ${id} not found`);
    return this.handle(id);
  }

  setStatus(id: string, status: string) {
    this.instances.set(id, status);
  }

  private handle(id: string) {
    return { id, status: async () => ({ status: this.instances.get(id) }) };
  }
}

function makeEnv(workflow: FakeWorkflow, overrides: Partial<Record<string, unknown>> = {}): Env {
  return {
    ENVIRONMENT: "staging",
    SERVICE_NAME: "nexa-background-engine",
    MAX_CONCURRENCY: "3",
    MAX_STEP_RETRIES: "3",
    EXECUTION_BUDGET_MS: "30000",
    INGEST_MAX_RECORDS_PER_SOURCE: "100",
    PERSIST_TO_SUPABASE: "off",
    NEXA_SHADOW_WORKFLOW: workflow,
    ...overrides,
  } as unknown as Env;
}

describe("refreshWindow (7-day cooldown arithmetic)", () => {
  const t0 = Date.UTC(2026, 11, 21, 2, 0, 0); // Monday 03:00 Africa/Lagos (UTC+1, no DST)

  it("is constant inside a seven-day window", () => {
    const w = refreshWindow(t0);
    expect(refreshWindow(t0 + 1)).toBe(w);
    expect(refreshWindow(t0 + WEEK_MS - 1)).toBe(w);
  });

  it("advances exactly once per seven days", () => {
    const w = refreshWindow(t0);
    expect(refreshWindow(t0 + WEEK_MS)).toBe(w + 1);
    // Consecutive Mondays are 7 days apart, so the cron can never be suppressed.
    expect(refreshWindow(t0 + 2 * WEEK_MS)).toBe(w + 2);
  });

  it("rejects an unusable clock instead of silently granting a new window", () => {
    expect(() => refreshWindow(0)).toThrow();
    expect(() => refreshWindow(Number.NaN)).toThrow();
  });

  it("derives a unique lock key per window, source and attempt", () => {
    const w = refreshWindow(t0);
    expect(refreshInstanceId(w, "remoteok", 0)).toBe(`shadow-w${w}-remoteok`);
    expect(refreshInstanceId(w, "remoteok", 1)).toBe(`shadow-w${w}-remoteok-r1`);
    expect(refreshInstanceId(w, "remoteok", 0)).not.toBe(refreshInstanceId(w + 1, "remoteok", 0));
    expect(refreshInstanceId(w, "remoteok", 0)).not.toBe(refreshInstanceId(w, "remotive", 0));
  });

  it("states a hard per-window record ceiling", () => {
    expect(windowRecordCeiling(makeEnv(new FakeWorkflow()))).toBe(100 * REFRESH_SOURCES.length);
    expect(windowRecordCeiling(makeEnv(new FakeWorkflow(), { INGEST_MAX_RECORDS_PER_SOURCE: undefined }))).toBe(
      400 * REFRESH_SOURCES.length,
    );
  });
});

describe("runRefreshWindow (cooldown + distributed lock)", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 201 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts exactly one run per source in a fresh window", async () => {
    const workflow = new FakeWorkflow();
    const events = await runRefreshWindow(makeEnv(workflow), 100);

    expect(events).toHaveLength(REFRESH_SOURCES.length);
    expect(events.every((e) => e.action === "started")).toBe(true);
    expect(workflow.instances.size).toBe(REFRESH_SOURCES.length);
  });

  it("REFUSES repeated triggers in the same window (no cooldown bypass)", async () => {
    const workflow = new FakeWorkflow();
    const env = makeEnv(workflow);
    const window = 100;

    await runRefreshWindow(env, window);
    const instancesAfterFirst = workflow.instances.size;

    for (let i = 0; i < 5; i += 1) {
      const again = await runRefreshWindow(env, window);
      expect(again.every((e) => e.action === "skipped" && e.reason === "cooldown_active")).toBe(true);
    }

    // Five repeat triggers produced ZERO additional workflow instances.
    expect(workflow.instances.size).toBe(instancesAfterFirst);
  });

  it("allows at most one retry per source per window, then stops", async () => {
    const workflow = new FakeWorkflow();
    const env = makeEnv(workflow);
    const window = 100;
    await runRefreshWindow(env, window);

    const source = REFRESH_SOURCES[0];
    workflow.setStatus(refreshInstanceId(window, source, 0), "errored");

    const second = await runRefreshWindow(env, window);
    const retried = second.find((e) => e.source === source);
    expect(retried?.action).toBe("retried");
    expect(retried?.instanceId).toBe(refreshInstanceId(window, source, 1));

    // The retry also fails: no third attempt, ever.
    workflow.setStatus(refreshInstanceId(window, source, 1), "errored");
    const third = await runRefreshWindow(env, window);
    const exhausted = third.find((e) => e.source === source);
    expect(exhausted?.action).toBe("skipped");
    expect(exhausted?.reason).toBe("retry_exhausted");

    const fourth = await runRefreshWindow(env, window);
    expect(fourth.find((e) => e.source === source)?.reason).toBe("retry_exhausted");
    // 5 sources + exactly 1 retry instance.
    expect(workflow.instances.size).toBe(REFRESH_SOURCES.length + 1);
    expect(MAX_WINDOW_ATTEMPTS).toBe(2);
  });

  it("opens a new window only after seven days elapse", async () => {
    const workflow = new FakeWorkflow();
    const env = makeEnv(workflow);
    await runRefreshWindow(env, 100);
    const fresh = await runRefreshWindow(env, 101);
    expect(fresh.every((e) => e.action === "started")).toBe(true);
    expect(workflow.instances.size).toBe(REFRESH_SOURCES.length * 2);
  });

  it("records every start and every skip durably", async () => {
    const workflow = new FakeWorkflow();
    const env = makeEnv(workflow, {
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: "https://kvqldixbjdtrdfsxbdgz.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-key",
      ALLOWED_SUPABASE_PROJECT_REFS: "kvqldjcbjdtrdfsxbdgz,kvqldixbjdtrdfsxbdgz",
    });

    await runRefreshWindow(env, 100);
    const posts = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const startedRows = posts.map((c) => JSON.parse((c[1] as { body: string }).body)[0]);
    expect(startedRows).toHaveLength(REFRESH_SOURCES.length);
    expect(startedRows.every((r) => r.source === "scheduler" && /started/.test(r.error))).toBe(true);

    await runRefreshWindow(env, 100);
    const after = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .slice(REFRESH_SOURCES.length)
      .map((c) => JSON.parse((c[1] as { body: string }).body)[0]);
    expect(after).toHaveLength(REFRESH_SOURCES.length);
    expect(after.every((r) => /cooldown_active/.test(r.error))).toBe(true);
  });

  it("never fails the refresh when the ledger write fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    const workflow = new FakeWorkflow();
    const env = makeEnv(workflow, {
      PERSIST_TO_SUPABASE: "on",
      SUPABASE_URL: "https://kvqldixbjdtrdfsxbdgz.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-key",
      ALLOWED_SUPABASE_PROJECT_REFS: "kvqldixbjdtrdfsxbdgz",
    });
    const events = await runRefreshWindow(env, 100);
    expect(events.every((e) => e.action === "started")).toBe(true);
  });

  it("refuses to run in production when persistence is not authorised", async () => {
    const workflow = new FakeWorkflow();
    await expect(runRefreshWindow(makeEnv(workflow, { ENVIRONMENT: "production" }), 100)).rejects.toThrow(
      /persistence is not authorized/i,
    );
    expect(workflow.instances.size).toBe(0);
  });

  it("recordRefreshEvent is a no-op (never a throw) when persistence is off", async () => {
    const res = await recordRefreshEvent(makeEnv(new FakeWorkflow()), {
      window: 1,
      source: "remoteok",
      attempt: 0,
      action: "skipped",
      reason: "cooldown_active",
      instanceId: "shadow-w1-remoteok",
    });
    expect(res.recorded).toBe(false);
    expect(res.detail).toBe("persistence_disabled");
  });
});
