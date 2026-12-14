// Workflow instance helpers built on Cloudflare's REAL Workflows API.
//
// Two behaviours the previous revision got wrong, both verified against the
// installed `@cloudflare/workers-types` definitions and a live `wrangler dev`
// run (wrangler 4.173.1):
//
//  1. `WorkflowInstance.status()` is an async METHOD returning
//     `{ status, error?, output? }`. It is not a `status` property. Reading
//     `.status` off the instance yielded `undefined`, so the status endpoint
//     answered `{"instance":{}}` with no status at all.
//
//  2. `Workflow.create({ id })` THROWS when the id already exists:
//     `(instance.already_exists) Workflow instance with id "x" already exists`.
//     Returning 500 there breaks idempotent retries. Instead we treat that
//     specific code as "already triggered": fetch the existing instance and
//     report ITS REAL status -- never a fabricated success.

/** Structured snapshot of a workflow instance, safe to return over HTTP. */
export interface WorkflowSnapshot {
  instanceId: string;
  status: string;
  error?: { name: string; message: string };
  output?: unknown;
}

type WorkflowStatus = { status: string; error?: { name: string; message: string }; output?: unknown };

function toSnapshot(id: string, st: WorkflowStatus): WorkflowSnapshot {
  const snap: WorkflowSnapshot = { instanceId: id, status: st.status };
  if (st.error !== undefined) snap.error = st.error;
  if (st.output !== undefined) snap.output = st.output;
  return snap;
}

/** Read the current status of an existing instance. */
export async function getInstanceSnapshot(
  workflow: Workflow<unknown>,
  id: string,
): Promise<WorkflowSnapshot> {
  const instance = await workflow.get(id);
  const st = await instance.status();
  return toSnapshot(instance.id ?? id, st);
}

/**
 * True when the error is Cloudflare's duplicate-instance rejection.
 *
 * The runtime raises `(instance.already_exists) ...`; we match both the
 * numeric `code` (if a version exposes one) and the textual code, so this is
 * robust across wrangler/workerd versions.
 */
export function isAlreadyExistsError(err: unknown): boolean {
  const anyErr = err as { code?: unknown; message?: unknown } | null;
  if (!anyErr) return false;
  if (anyErr.code === 40901 || anyErr.code === "instance.already_exists") return true;
  const message = typeof anyErr.message === "string" ? anyErr.message : String(err);
  return message.includes("instance.already_exists") || /already exists/i.test(message);
}

export interface TriggerOutcome {
  /** true only when this call created the instance; false when it already existed. */
  created: boolean;
  snapshot: WorkflowSnapshot;
}

/**
 * Create a workflow instance idempotently, or return the existing instance's
 * real status when the id is already taken.
 */
export async function createOrGetInstance(
  workflow: Workflow<never>,
  id: string,
  params: unknown,
): Promise<TriggerOutcome> {
  try {
    const instance = await workflow.create({ id, params: params as never });
    const st = await instance.status();
    return { created: true, snapshot: toSnapshot(instance.id ?? id, st) };
  } catch (err) {
    if (!isAlreadyExistsError(err)) throw err;
    // Duplicate trigger (client retry / replay). Report the EXISTING
    // instance's actual status rather than pretending the trigger succeeded.
    const snapshot = await getInstanceSnapshot(workflow as unknown as Workflow<unknown>, id);
    return { created: false, snapshot };
  }
}
