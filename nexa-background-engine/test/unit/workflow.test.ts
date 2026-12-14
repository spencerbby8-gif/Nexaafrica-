import { describe, it, expect } from "vitest";
import { createOrGetInstance, getInstanceSnapshot, isAlreadyExistsError } from "../../src/lib/workflow";

// Fake Workflow binding that mirrors the REAL Cloudflare API shape:
//   - create({id}) THROWS `(instance.already_exists) ...` when the id exists
//   - instance.status() is an async METHOD returning { status, error?, output? }
//     (it is NOT a `status` property)
type FakeStatus = { status: string; error?: { name: string; message: string }; output?: unknown };

function makeFakeWorkflow(seed: Record<string, FakeStatus> = {}) {
  const instances = new Map<string, FakeStatus>(Object.entries(seed));
  const created: Array<{ id: string; params: unknown }> = [];

  const handle = (id: string) => ({
    id,
    async status() {
      const st = instances.get(id);
      if (!st) throw new Error(`no such instance: ${id}`);
      return st;
    },
  });

  const workflow = {
    async create(opts: { id?: string; params?: unknown }) {
      const id = String(opts?.id);
      if (instances.has(id)) {
        const err = new Error(`(instance.already_exists) Workflow instance with id "${id}" already exists`);
        (err as unknown as { code: string }).code = "instance.already_exists";
        throw err;
      }
      instances.set(id, { status: "queued" });
      created.push({ id, params: opts?.params });
      return handle(id);
    },
    async get(id: string) {
      return handle(id);
    },
  };

  return { workflow, instances, created };
}

describe("isAlreadyExistsError", () => {
  it("detects the textual instance.already_exists code", () => {
    const err = new Error('(instance.already_exists) Workflow instance with id "a" already exists');
    expect(isAlreadyExistsError(err)).toBe(true);
  });

  it("detects a structured code", () => {
    expect(isAlreadyExistsError({ code: "instance.already_exists", message: "x" })).toBe(true);
    expect(isAlreadyExistsError({ code: 40901, message: "x" })).toBe(true);
  });

  it("does not treat unrelated errors as duplicates", () => {
    expect(isAlreadyExistsError(new Error("boom"))).toBe(false);
    expect(isAlreadyExistsError(undefined)).toBe(false);
    expect(isAlreadyExistsError(null)).toBe(false);
  });
});

describe("getInstanceSnapshot", () => {
  it("awaits status() and returns the real status (not an empty object)", async () => {
    const { workflow } = makeFakeWorkflow({ a1: { status: "complete", output: { ok: true } } });
    const snap = await getInstanceSnapshot(workflow as never, "a1");
    expect(snap.instanceId).toBe("a1");
    expect(snap.status).toBe("complete");
    expect(snap.output).toEqual({ ok: true });
  });

  it("propagates errors for unknown instances instead of inventing a status", async () => {
    const { workflow } = makeFakeWorkflow();
    await expect(getInstanceSnapshot(workflow as never, "missing")).rejects.toThrow(/no such instance/);
  });
});

describe("createOrGetInstance (idempotency)", () => {
  it("creates a new instance and reports created=true with its status", async () => {
    const { workflow, created } = makeFakeWorkflow();
    const out = await createOrGetInstance(workflow as never, "k1", { keyPrefix: "test" });
    expect(out.created).toBe(true);
    expect(out.snapshot.status).toBe("queued");
    expect(created).toHaveLength(1);
    expect(created[0].params).toEqual({ keyPrefix: "test" });
  });

  it("returns the EXISTING instance's real status on duplicate ids (no false success)", async () => {
    const { workflow, created } = makeFakeWorkflow({ k1: { status: "complete", output: { key: "test/x.json" } } });
    const out = await createOrGetInstance(workflow as never, "k1", {});
    expect(out.created).toBe(false);
    expect(out.snapshot.status).toBe("complete");
    expect(out.snapshot.output).toEqual({ key: "test/x.json" });
    expect(created).toHaveLength(0); // nothing new was started
  });

  it("does not mask unrelated create errors as duplicates", async () => {
    const workflow = {
      async create() {
        throw new Error("account quota exceeded");
      },
      async get() {
        throw new Error("unreachable");
      },
    };
    await expect(createOrGetInstance(workflow as never, "k1", {})).rejects.toThrow(/quota/);
  });
});
