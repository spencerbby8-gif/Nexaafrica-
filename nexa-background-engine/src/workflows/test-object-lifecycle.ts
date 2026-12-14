// Cloudflare Workflows foundation for NEXA's background engine.
//
// This is a HARMLESS test workflow that exercises the durable execution
// primitives (retries, recovery, idempotency, execution budget) by writing a
// test object to the DEVELOPMENT-ONLY R2 bucket, reading it back, verifying it,
// and deleting it. It never touches production data or runs scraping / AI work
// (those are later phases).
//
// Durable steps:
//   - "generate-object-key" : creates a unique, sanitized key under the prefix.
//   - "write-test-object"    : writes JSON (retry: exponential, 3 attempts).
//   - "read-test-object"     : reads it back and parses (retry: 2 attempts).
//   - "delete-test-object"   : deletes it (retry: exponential, 3 attempts).
//
// Idempotency / recovery: each `step.do` is durable and re-runs only if it did
// not complete; the instance id (supplied by the trigger as Idempotency-Key)
// guarantees only one instance per key. The ExecutionBudget aborts the workflow
// if it exceeds the configured time/step limits.

import { WorkflowEntrypoint, WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import type { TestObjectParams, TestObjectResult } from "../types";
import type { ServiceLimits } from "../lib/config";
import { ExecutionBudget } from "../lib/budget";
import { writeTestObject, readTestObject, deleteTestObject } from "../lib/r2";
import { makeLogger } from "../lib/log";

export class TestObjectLifecycleWorkflow extends WorkflowEntrypoint<Env, TestObjectParams> {
  async run(event: WorkflowEvent<TestObjectParams>, step: WorkflowStep): Promise<TestObjectResult> {
    const params = event.payload ?? {};
    const env = this.env;
    const logger = makeLogger(env, (env.LOG_LEVEL ?? "info") as ServiceLimits["logLevel"]);
    const budget = new ExecutionBudget(params.executionBudgetMs ?? 30000, params.maxSteps ?? 12);

    const key = await step.do("generate-object-key", async () => {
      const raw = (params.keyPrefix ?? "test").replace(/[^A-Za-z0-9-_/]/g, "");
      const prefix = raw || "test";
      return `${prefix}/${crypto.randomUUID()}.json`;
    });

    const written = await step.do(
      "write-test-object",
      { retries: { limit: 3, delay: "1 second", backoff: "exponential" } },
      async () => {
        budget.check("write-test-object");
        const bucket = env.NEXA_OBJECTS;
        if (!bucket) throw new Error("NEXA_OBJECTS binding is not configured (dev/staging only)");
        const res = await writeTestObject(bucket, {
          key,
          payload: {
            service: env.SERVICE_NAME,
            environment: env.ENVIRONMENT,
            createdAt: new Date().toISOString(),
            data: params.payload ?? { hello: "nexa-background-engine" },
          },
        });
        return { ok: true, size: res.size };
      },
    );

    const read = await step.do(
      "read-test-object",
      { retries: { limit: 2, delay: "1 second" } },
      async () => {
        budget.check("read-test-object");
        const bucket = env.NEXA_OBJECTS;
        if (!bucket) throw new Error("NEXA_OBJECTS binding is not configured (dev/staging only)");
        const res = await readTestObject(bucket, key);
        const parsed = JSON.parse(res.text) as { data?: unknown };
        return { ok: true, size: res.size, hasData: parsed.data !== undefined };
      },
    );

    const deleted = await step.do(
      "delete-test-object",
      { retries: { limit: 3, delay: "1 second", backoff: "exponential" } },
      async () => {
        budget.check("delete-test-object");
        const bucket = env.NEXA_OBJECTS;
        if (!bucket) throw new Error("NEXA_OBJECTS binding is not configured (dev/staging only)");
        const res = await deleteTestObject(bucket, key);
        return { ok: res.deleted };
      },
    );

    const result: TestObjectResult = {
      key,
      written: written.ok,
      read: read.ok,
      deleted: deleted.ok,
      size: written.size,
      durationMs: budget.elapsed(),
      steps: budget.steps,
    };

    logger.info("test-object-lifecycle completed", {
      key,
      steps: result.steps,
      durationMs: result.durationMs,
    });
    return result;
  }
}
