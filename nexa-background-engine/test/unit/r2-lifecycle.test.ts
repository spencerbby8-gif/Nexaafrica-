import { describe, it, expect } from "vitest";
import { writeTestObject, readTestObject, deleteTestObject } from "../../src/lib/r2";

// In-memory fake R2 bucket (only the methods our helpers use).
function makeFakeR2() {
  const store = new Map<string, string>();
  const bucket = {
    async put(key: string, value: string) {
      store.set(key, value);
      return { key, size: value.length } as R2Object;
    },
    async get(key: string) {
      const v = store.get(key);
      if (v === undefined) return null;
      return { key, size: v.length, text: async () => v, json: async () => JSON.parse(v) } as unknown as R2ObjectBody;
    },
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      keys.forEach((k) => store.delete(k));
    },
    async head() {
      return null;
    },
    async list() {
      return { objects: [], delimitedPrefixes: [], truncated: false } as R2Objects;
    },
  } as unknown as R2Bucket;
  return { bucket, store };
}

describe("R2 lifecycle (harmless test object)", () => {
  it("writes, reads, and deletes a test object", async () => {
    const { bucket } = makeFakeR2();
    const key = "test/unit-123.json";

    const w = await writeTestObject(bucket, { key, payload: { hello: "world" } });
    expect(w.size).toBeGreaterThan(0);

    const r = await readTestObject(bucket, key);
    expect(JSON.parse(r.text).hello).toBe("world");

    const d = await deleteTestObject(bucket, key);
    expect(d.deleted).toBe(true);

    expect(await bucket.get(key)).toBeNull();
  });
});
