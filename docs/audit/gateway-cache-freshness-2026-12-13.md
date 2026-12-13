# AI gateway cache — guaranteeing a fresh provider request

**Scope:** before any MAT Cover re-verification, establish how to obtain a *current*
verdict rather than a replayed one. No AI processing was run. No production write.

## The mechanism

`lib/ai/gateway.ts` memoises **successful** gateway results in a module-level `Map`:

```ts
const cache = new Map<string, { result: GatewayResult; timestamp: number }>()
const CACHE_TTL = 24 * 60 * 60 * 1000          // 24 hours
function cacheKey(req) { /* sha256(agentId:jobId:prompt:systemInstruction) */ }
```

A hit returns **before** `orchestrate()` runs. Consequences:

| | cache hit | real request |
|---|---|---|
| provider HTTP calls | **0** | ≥1 |
| `ProviderBudget.spent` | **0** | ≥1 |
| answer | the **previous** one | current |
| `servedFrom` (new) | `'cache'` | `'provider'` |

The dangerous part is that a replayed answer is *indistinguishable* from a genuine
"verified, nothing new found" result: both show `spent: 0` and both return a
well-formed verdict. An operator re-verifying MAT Cover inside the 24h window would
get the old answer back and could reasonably read that as fresh evidence.

**This was measured, not assumed** — it is what made a targeted-verification test
in `lib/ai/__tests__/targeted-job-isolation.test.ts` fail until each test used a
unique job id: the second test's "provider was called" assertion saw 0 calls
because the first test's success had been memoised.

## What changed

1. `AIRequest.bypassCache?: boolean` — when true, the cache is skipped and a real
   provider request is made (the fresh result then replaces the memoised one).
2. `GatewayResult` now reports provenance: `servedFrom: 'cache' | 'provider'`,
   `cacheBypassed`, `cacheAgeMs`. A replayed answer can no longer masquerade as a
   fresh verification in a response payload or a log line.
3. New log events: `cache_hit` (with `ageMs`) and `cache_bypassed`.
4. `clearGatewayCache()`, `clearGatewayCacheEntry(req)`, `gatewayCacheStats()`,
   `gatewayCacheLookup(req)` — so the cache's state is inspectable and purgeable
   instead of invisible.
5. Threaded end-to-end: `bypassCache` → `verifyJobReal(job, {fresh})` →
   `extractWithSingleAI(job, {fresh})` → `aiGateway({..., bypassCache})`. The
   targeted route now passes `fresh: true`, so **a targeted single-job
   re-verification always issues a real provider request.**

## How to guarantee a fresh MAT Cover verification

Any one of these, in increasing order of bluntness:

1. **Use the targeted route.** `POST /api/ai/process?jobId=<uuid>` now sets
   `fresh: true` internally — the verified path.
2. **Pass `bypassCache: true`** on the `AIRequest` for any other caller.
3. **Assert `servedFrom === 'provider'`** on the result. If it reads `'cache'`,
   the run was a replay; treat the verdict as stale.
4. **Purge first:** `clearGatewayCacheEntry(req)` for one logical request, or
   `clearGatewayCache()` for everything.

Non-options, recorded because they look like they would work and do not:

- **Waiting is unreliable.** The TTL is 24h, but the cache is in-process and
  per-instance: a different serverless instance has a cold cache, so the same
  request may be fresh on one instance and replayed on another.
- **Changing `batch`/`chain`/`trigger` does nothing** — none of them is part of
  the cache key.
- **A distinct `prompt` does force freshness**, but it also changes what is being
  asked, so it is not a neutral way to re-verify.

## Residual risk

- The cache is unbounded and never evicts expired entries; expired results are
  ignored on read but the `Map` only grows. A long-lived instance accumulates
  entries. Not fixed here — noted.
- `jobId` is optional in `AIRequest`. Two calls with `jobId` undefined and the same
  prompt collide on one cache key. In practice the verifier always passes a job id.
- A replayed result carries the **original** `AIResponse.latencyMs`, so latency
  telemetry cannot be used to infer freshness — `servedFrom` is the only reliable
  signal, which is why it was added.
