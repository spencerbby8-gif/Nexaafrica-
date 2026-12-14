// Harmless R2 object lifecycle helpers used by the test workflow.
// These operate on an injected R2Bucket so they are unit-testable without a
// real bucket. All keys are scoped to a caller-provided prefix (the workflow
// uses "test/...") so they can never touch production data.

export interface TestObjectWriteInput {
  key: string;
  payload: Record<string, unknown>;
  contentType?: string;
}

export async function writeTestObject(
  bucket: R2Bucket,
  input: TestObjectWriteInput,
): Promise<{ key: string; size: number }> {
  const body = JSON.stringify(input.payload);
  const obj = await bucket.put(input.key, body, {
    httpMetadata: { contentType: input.contentType ?? "application/json" },
  });
  return { key: input.key, size: obj.size };
}

export async function readTestObject(
  bucket: R2Bucket,
  key: string,
): Promise<{ key: string; size: number; text: string }> {
  const obj = await bucket.get(key);
  if (!obj) {
    throw new Error(`test object not found: ${key}`);
  }
  const text = await obj.text();
  return { key, size: obj.size, text };
}

export async function deleteTestObject(
  bucket: R2Bucket,
  key: string,
): Promise<{ key: string; deleted: true }> {
  await bucket.delete(key);
  return { key, deleted: true as const };
}
