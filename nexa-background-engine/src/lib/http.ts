// Small HTTP helpers for the Worker fetch handler.

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: Request,
): Promise<T | null> {
  try {
    const ct = req.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) return null;
    return (await req.json()) as T;
  } catch {
    return null;
  }
}
