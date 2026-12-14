// Secure internal-trigger authorization.
//
// Internal endpoints require a shared secret supplied via the
// `X-Nexa-Internal-Token` header (or `Authorization: Bearer <token>`).
// Comparison is constant-time to avoid timing side-channels.
// If the expected token is not configured, ALL internal calls are rejected
// (fail closed).

const ENCODER = new TextEncoder();

export function timingSafeEqualString(a: string, b: string): boolean {
  const ab = ENCODER.encode(a);
  const bb = ENCODER.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function readInternalToken(req: Request): string | null {
  const header = req.headers.get("x-nexa-internal-token");
  if (header) return header;

  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

export function verifyInternalToken(req: Request, env: Env): boolean {
  const expected = env.INTERNAL_API_TOKEN;
  // Fail closed: no configured token => reject everything.
  if (!expected) return false;

  const provided = readInternalToken(req);
  if (!provided) return false;

  return timingSafeEqualString(provided, expected);
}
