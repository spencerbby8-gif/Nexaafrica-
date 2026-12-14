// Idempotency-key handling for internal triggers.
//
// The caller-supplied Idempotency-Key becomes the Cloudflare Workflow instance
// id. Cloudflare dedupes instances by id, so re-submitting the same key returns
// the same (already-running or completed) instance -- this is what makes
// triggering idempotent and safe to retry at the edge.

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

export class InvalidIdempotencyKeyError extends Error {
  constructor(message = "invalid idempotency key") {
    super(message);
    this.name = "InvalidIdempotencyKeyError";
  }
}

export function normalizeIdempotencyKey(raw: string): string {
  const key = (raw ?? "").trim();
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) {
    throw new InvalidIdempotencyKeyError();
  }
  return key;
}
