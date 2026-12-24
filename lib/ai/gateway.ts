import { normalizeProviderText } from './provider-text'
import { reserveModelRequest, finishModelRequest } from './request-budget'
/**
 * AI Gateway — Single entry point for every AI request
 * Supports automatic routing, retries, fallback, health checks, cost tracking
 */

import { getProviders, getProvider, refreshProviderRegistry } from './providers/dynamic-registry'
import type { ProviderId } from './providers/types'
import { createHash } from "crypto"

export interface AIRequest {
  allowedProviders?: ProviderId[];
  prompt: string
  systemInstruction?: string
  responseSchema?: any
  temperature?: number
  maxTokens?: number
  agentId: string
  jobId?: string
  /**
   * Force a REAL provider request for this call, ignoring the 24h success cache.
   *
   * Added for re-verification: `aiGateway` memoises a successful result keyed on
   * `agentId:jobId:prompt:systemInstruction` for `CACHE_TTL`. A repeat
   * verification of the same job therefore returns the previous answer without
   * touching a provider at all, and the caller cannot tell the difference —
   * `providerBudget.snapshot().spent` simply reads 0. A "fresh look" at a job
   * must state that it wants one; without this flag any re-run inside the TTL is
   * a replayed answer.
   */
  bypassCache?: boolean
}

export interface AIResponse {
  text: string; provider: ProviderId; model: string; latencyMs: number
  tokensInput?: number; tokensOutput?: number; costCents?: number
}

export interface ProviderCallDiag {
  requestId?: string;
  provider: string; model: string; event: 'attempt' | 'success' | 'failure'
  httpStatus?: number; errorCode?: string; errorMessage?: string; errorBody?: string
  retryCount: number; durationMs?: number; promptLen?: number; responseLen?: number
}

export interface GatewayResult {
  response: AIResponse; fallbackUsed: boolean; fallbackChain: ProviderId[]
  disagreements?: any[]; diag: ProviderCallDiag[]
  /**
   * How this result was produced. `'cache'` means NO provider request was made:
   * the answer is a replay of an earlier success. `'provider'` means a real
   * request was issued. `cacheBypassed` records that the caller asked for one.
   */
  servedFrom?: 'cache' | 'provider'
  cacheBypassed?: boolean
  cacheAgeMs?: number | null
}

const cache = new Map<string, { result: GatewayResult; timestamp: number }>()
export const CACHE_TTL = 24 * 60 * 60 * 1000

/**
 * Hard ceiling on memoised entries. The 24h TTL alone does not bound the Map: on
 * a long-lived instance every distinct (job, prompt) pair ever seen stays resident
 * until an explicit purge, because expiry was only ever checked on read. Expired
 * entries are now swept, and this cap bounds the survivors.
 */
export const CACHE_MAX_ENTRIES = 256

/**
 * Cache observability. `aiGateway` returns its result through `cached: true`
 * fields on the response envelope; these helpers let a caller prove the
 * difference between "the provider was actually asked" and "a previous answer
 * was replayed".
 */
export function gatewayCacheStats(now = Date.now()): {
  entries: number; ttlMs: number; expired: number; maxEntries: number; keyed: boolean
} {
  let expired = 0
  for (const e of cache.values()) if (now - e.timestamp >= CACHE_TTL) expired++
  return { entries: cache.size, ttlMs: CACHE_TTL, expired, maxEntries: CACHE_MAX_ENTRIES, keyed: true }
}

/** Test/ops hook: drop every memoised result. */
export function clearGatewayCache(): void {
  cache.clear()
}

/** Drop the memoised result for one logical request. */
export function clearGatewayCacheEntry(req: AIRequest): void {
  const key = cacheKey(req)
  if (key) cache.delete(key)
}

/**
 * Remove every expired entry. Returns how many were dropped.
 *
 * Called opportunistically on each gateway invocation, so a long-lived process
 * cannot accumulate dead entries. Never evicts a live entry.
 */
export function evictExpiredGatewayCacheEntries(now = Date.now()): number {
  let dropped = 0
  for (const [k, e] of cache) {
    if (now - e.timestamp >= CACHE_TTL) { cache.delete(k); dropped++ }
  }
  return dropped
}

/** Drop the oldest entries until `size <= CACHE_MAX_ENTRIES`. */
function enforceCacheBound(): number {
  let dropped = 0
  while (cache.size > CACHE_MAX_ENTRIES) {
    // Map preserves insertion order, so the first key is the oldest write.
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
    dropped++
  }
  return dropped
}

/** Inspect a single entry without mutating it. */
export function gatewayCacheLookup(req: AIRequest): {
  cached: boolean; ageMs: number | null; cacheable: boolean
} {
  const key = cacheKey(req)
  // A request with no job id is never cacheable, so it can never be a hit.
  if (!key) return { cached: false, ageMs: null, cacheable: false }
  const hit = cache.get(key)
  if (!hit) return { cached: false, ageMs: null, cacheable: true }
  const ageMs = Date.now() - hit.timestamp
  return { cached: ageMs < CACHE_TTL, ageMs, cacheable: true }
}

/**
 * Cache identity, or `null` when this request may not be cached.
 *
 * [FIX] A request with no `jobId` used to key on `agentId:<empty>:prompt:...`, so
 * two DIFFERENT jobs sharing a prompt collapsed onto one entry: the second job
 * could be handed the first job's verdict. Since `jobId` is optional on
 * `AIRequest` and the prompt is frequently job-independent (the same extraction
 * instructions for every posting), that was not a theoretical collision. A
 * job-less request is now never read from or written to the cache — it always
 * issues a real provider request.
 */
function cacheKey(req: AIRequest): string | null {
  if (!req.jobId) return null
  // [FIX #5] Use SHA-256 hash of full prompt + system instruction to prevent
  // collisions between different jobs with similar prompt prefixes.
  const raw = `${req.agentId}:${req.jobId}:${req.prompt}:${req.systemInstruction || ''}`
  return createHash("sha256").update(raw).digest("hex").slice(0, 32)
}

function gwLog(jobId: string | undefined, agentId: string, event: string, data: Record<string, unknown>) {
  try { console.log(JSON.stringify({ scope:"ai_gateway", ts:Date.now(), jobId:jobId||'-', agentId, event, ...data })); } catch {}
}

export async function callProvider(providerId: ProviderId, req: AIRequest, retryCount: number, diag: ProviderCallDiag[]): Promise<AIResponse> {
  const cfg=getProvider(providerId)
  if(!cfg?.enabled || !process.env[cfg.envKey]) throw new Error('Provider unavailable')
  const reservation=await reserveModelRequest({jobId:req.jobId,agentId:req.agentId,provider:providerId,model:cfg.model})
  const start=diag.length
  try {
    const response=await callProviderTransport(providerId,req,retryCount,diag)
    const text=normalizeProviderText(response.text)
    await finishModelRequest(reservation,'success')
    return {...response,text}
  } catch(error) {
    await finishModelRequest(reservation,'failure',error instanceof Error?error.name:'Error')
    throw error
  } finally { for(let i=start;i<diag.length;i++) diag[i].requestId=reservation.id }
}

async function callProviderTransport(providerId: ProviderId, req: AIRequest, retryCount: number, diag: ProviderCallDiag[]): Promise<AIResponse> {
  const cfg = getProvider(providerId)
  if (!cfg) throw new Error(`Provider ${providerId} not found`)
  if (!cfg.enabled) throw new Error(`Provider ${providerId} is disabled`)
  const apiKey = process.env[cfg.envKey]
  if (!apiKey) throw new Error(`Missing env ${cfg.envKey} for provider ${providerId}`)
  const start = Date.now()
  const promptLen = req.prompt.length

  diag.push({ provider: providerId, model: cfg.model, event: "attempt", retryCount, promptLen })

  try {
    if (providerId.startsWith('gemini')) {
      const { GoogleGenAI } = await import("@google/genai")
      const ai = new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } })
      const geminiTimeoutMs = cfg.timeoutMs ?? 15000
      const result = await Promise.race([
        ai.models.generateContent({
        model: cfg.model,
        contents: [{ role: "user", parts: [{ text: req.prompt }] }],
        config: {
          systemInstruction: req.systemInstruction, temperature: req.temperature ?? 0.3,
          maxOutputTokens: req.maxTokens ?? 1024,
          // Gemini 3.x models think by default. For structured extraction and
          // CV transformation we need fast, deterministic JSON — thinking
          // burned the token budget in the live JSON probe (gemini-3.5-flash
          // returned unusable output at 6.9s latency, 2026-08-12) and adds
          // latency to every call. thinkingBudget 0 = no hidden reasoning.
          thinkingConfig: { thinkingBudget: 0 },
          ...(req.responseSchema ? { responseMimeType:"application/json", responseSchema:req.responseSchema } : {}),
        },
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`gemini timeout after ${geminiTimeoutMs}ms`)), geminiTimeoutMs)),
      ])
      const text = result.text || ""
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "success", retryCount, durationMs: latency, promptLen, responseLen: text.length })
      gwLog(req.jobId, req.agentId, "provider_success", { provider: providerId, latencyMs: latency, tokensIn: result.usageMetadata?.promptTokenCount, tokensOut: result.usageMetadata?.candidatesTokenCount })
      return { text, provider: providerId, model: cfg.model, latencyMs: latency, tokensInput: result.usageMetadata?.promptTokenCount, tokensOutput: result.usageMetadata?.candidatesTokenCount, costCents: Math.round(((result.usageMetadata?.promptTokenCount||0)+(result.usageMetadata?.candidatesTokenCount||0))*cfg.costPer1kTokens/1000) }
    }

    const openAICompat: ProviderId[] = ["groq","cerebras","openrouter","github_models","mistral","mistral_backup","nvidia","llm7","llm7_fast","freerouter","antigravity"]
    if (openAICompat.includes(providerId)) {
      const urls: Record<string,string> = {
        groq: "https://api.groq.com/openai/v1/chat/completions",
        cerebras: "https://api.cerebras.ai/v1/chat/completions",
        openrouter: "https://openrouter.ai/api/v1/chat/completions",
        github_models: "https://models.github.ai/inference/chat/completions",
        mistral: "https://api.mistral.ai/v1/chat/completions",
        mistral_backup: "https://api.mistral.ai/v1/chat/completions",
        nvidia: "https://integrate.api.nvidia.com/v1/chat/completions",
        // [PHASE-4] LLM7 unified gateway (OpenAI-compatible, Bearer auth).
        llm7: "https://api.llm7.io/v1/chat/completions",
        llm7_fast: "https://api.llm7.io/v1/chat/completions",
        freerouter: "https://freerouter.eu.cc/v1/chat/completions",
        // [PHASE-5] Antigravity free router (Netlify). OpenAI-compatible over
        // 30 free models; Bearer auth verified 2026-12-25.
        antigravity: "https://free-ai-api-router.netlify.app/v1/chat/completions",
      }
      // [PHASE-4C] FreeRouter serves reasoning models (kimi-k3): thinking
      // consumes output budget BEFORE the JSON answer. Floor the budget so
      // reasoning never starves the structured result (8k headroom; the
      // gateway bills actual usage only).
      const resolvedMaxTokens = providerId === "freerouter" ? Math.max(req.maxTokens ?? 1024, 8192) : (req.maxTokens ?? 1024)
      const body: any = {
        // GitHub Models serves namespaced ids (openai/gpt-4o-mini); other
        // OpenAI-compatible providers take the bare model name.
        model:
          providerId === "github_models" && !String(cfg.model).includes("/")
            ? `openai/${cfg.model}`
            : cfg.model,
        messages: [...(req.systemInstruction?[{role:"system",content:req.systemInstruction}]:[]), {role:"user",content:req.prompt}],
        temperature: req.temperature??0.3, max_tokens: resolvedMaxTokens,
      }
      // [PHASE-4C] Kimi K3 (served via FreeRouter) reasons by default and
      // temperature is fixed at 1.0 upstream: reasoning can consume the
      // whole output budget before the JSON answer (observed: finish_reason
      // "length", empty content). Constrain reasoning to the minimum needed
      // for extraction and honor Kimi's fixed temperature.
      if (providerId === "freerouter" && /kimi/i.test(String(cfg.model))) {
        body.reasoning_effort = "low"
        body.temperature = 1.0
      }
      // OpenRouter: free-tier key routes through deepinfra.
      if (providerId === "openrouter") {
        body.provider = { order: ["deepinfra"], allow_fallbacks: false }
      }
      const headers: any = { "Content-Type":"application/json", "Authorization":`Bearer ${apiKey}` }
      // GitHub Models moved off models.inference.ai.azure.com (that host no
      // longer resolves) to models.github.ai; the new surface takes a bare
      // Bearer token and namespaced model ids (openai/gpt-4o-mini), and does
      // not need the retired api-version preview header.
      if (providerId === "github_models") {
        headers["Accept"] = "application/json"
      }
      const res = await fetch(urls[providerId], {
        redirect: "error",
        method: "POST",
        headers,
        body: JSON.stringify(body),
        // [RELIABILITY] timeoutMs from provider config was declared but never
        // applied — a hung provider could strand a queue worker indefinitely.
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 15000),
      })
      if (!res.ok) {
        const errText = await res.text()
        const latency = Date.now() - start
        let ec = `${res.status}`, em = errText.slice(0,500)
        try { const j=JSON.parse(errText); ec=j.error?.code||j.error?.type||ec; em=j.error?.message||em } catch {}
        diag.push({ provider: providerId, model: cfg.model, event: "failure", httpStatus: res.status, errorCode: ec, errorMessage: em, errorBody: errText.slice(0,1000), retryCount, durationMs: latency, promptLen })
        gwLog(req.jobId, req.agentId, "provider_error", { provider: providerId, status: res.status, errorCode: ec, errorMessage: em.slice(0,200) })
        throw new Error(`${providerId} ${res.status} (${ec}): ${em.slice(0,200)}`)
      }
      const data = await res.json() as any
      const text = data.choices?.[0]?.message?.content || ""
      // [PHASE-4C] FreeRouter may serve a different underlying model than
      // requested (routing gateway). Preserve the real model identity in
      // provenance so job_ai_intelligence.model_version reflects truth.
      const frHeaderModel = providerId === "freerouter" ? (res.headers.get("X-Free-Router-Model") || res.headers.get("x-free-router-model")) : null
      const resolvedModel = providerId === "freerouter" && (typeof data?.model === "string" && data.model.length > 0)
        ? data.model
        : (frHeaderModel || cfg.model)
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "success", retryCount, durationMs: latency, promptLen, responseLen: text.length })
      gwLog(req.jobId, req.agentId, "provider_success", { provider: providerId, latencyMs: latency, tokensIn: data.usage?.prompt_tokens, tokensOut: data.usage?.completion_tokens })
      return { text, provider: providerId, model: resolvedModel, latencyMs: latency, tokensInput: data.usage?.prompt_tokens, tokensOutput: data.usage?.completion_tokens, costCents: Math.round(((data.usage?.prompt_tokens||0)+(data.usage?.completion_tokens||0))*cfg.costPer1kTokens/1000) }
    }

    if (providerId === "cloudflare") {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID
      if (!accountId) throw new Error("Missing CLOUDFLARE_ACCOUNT_ID for Cloudflare provider")
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${cfg.model}`, {
        redirect: "error",
        method: "POST",
        headers: { "Authorization":`Bearer ${apiKey}`, "Content-Type":"application/json" },
        body: JSON.stringify({
          messages: [...(req.systemInstruction?[{role:"system",content:req.systemInstruction}]:[]), {role:"user",content:req.prompt}],
          max_tokens: req.maxTokens ?? 1024,
          temperature: req.temperature ?? 0.3,
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 15000),
      })
      if (!res.ok) {
        const errText = await res.text()
        const latency = Date.now() - start
        let ec = `${res.status}`, em = errText.slice(0,500)
        try { const j=JSON.parse(errText); ec=j.errors?.[0]?.code||ec; em=j.errors?.[0]?.message||em } catch {}
        diag.push({ provider: providerId, model: cfg.model, event: "failure", httpStatus: res.status, errorCode: ec, errorMessage: em, errorBody: errText.slice(0,1000), retryCount, durationMs: latency, promptLen })
        throw new Error(`Cloudflare ${res.status} (${ec}): ${em.slice(0,200)}`)
      }
      const data = await res.json() as any
      // Workers AI answers in two shapes: text-generation models put a string
      // in `result.response`, chat models return OpenAI-style
      // `result.choices[0].message.content`, and JSON-mode models can put an
      // OBJECT in `result.response`. Reading only the first case produced
      // "empty content" for every chat model and marked them unusable.
      const rawText = data.result?.response ?? data.result?.choices?.[0]?.message?.content ?? ""
      const text = typeof rawText === "string" ? rawText : rawText == null ? "" : JSON.stringify(rawText)
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "success", retryCount, durationMs: latency, promptLen, responseLen: text.length })
      return { text, provider: providerId, model: cfg.model, latencyMs: latency }
    }

    if (providerId === "cohere") {
      // Cohere v2 Chat API (official docs: docs.cohere.com/reference/chat)
      // Structured JSON via response_format {type:"json_object"} (Command A+
      // and Command R+ support it per official structured-outputs docs).
      const body: any = {
        model: cfg.model,
        messages: [...(req.systemInstruction?[{role:"system",content:req.systemInstruction}]:[]), {role:"user",content:req.prompt}],
        temperature: req.temperature ?? 0.3,
        max_tokens: req.maxTokens ?? 1024,
      }
      if (req.responseSchema) body.response_format = { type: "json_object", schema: req.responseSchema }
      const res = await fetch("https://api.cohere.com/v2/chat", {
        redirect: "error",
        method: "POST",
        headers: { "Content-Type":"application/json", "Authorization":`Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 30000),
      })
      if (!res.ok) {
        const errText = await res.text()
        const latency = Date.now() - start
        let ec = `${res.status}`, em = errText.slice(0,500)
        try { const j=JSON.parse(errText); ec=j.error?.code||ec; em=j.error?.message||j.message||em } catch {}
        diag.push({ provider: providerId, model: cfg.model, event: "failure", httpStatus: res.status, errorCode: ec, errorMessage: em, errorBody: errText.slice(0,1000), retryCount, durationMs: latency, promptLen })
        throw new Error(`Cohere ${res.status} (${ec}): ${em.slice(0,200)}`)
      }
      const data = await res.json() as any
      // v2 shape: { message: { role, content: [{ type:"text", text }] } }
      const text: string = data?.message?.content?.[0]?.text
        ?? (typeof data?.message?.content === 'string' ? data.message.content : '')
        ?? ''
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "success", retryCount, durationMs: latency, promptLen, responseLen: text.length })
      gwLog(req.jobId, req.agentId, "provider_success", { provider: providerId, latencyMs: latency, tokensIn: data?.usage?.tokens?.input_tokens, tokensOut: data?.usage?.tokens?.output_tokens })
      return { text, provider: providerId, model: cfg.model, latencyMs: latency, tokensInput: data?.usage?.tokens?.input_tokens, tokensOutput: data?.usage?.tokens?.output_tokens, costCents: Math.round(((data?.usage?.tokens?.input_tokens||0)+(data?.usage?.tokens?.output_tokens||0))*cfg.costPer1kTokens/1000) }
    }

    if (providerId === "huggingface") {
      const hfMessages: any[] = [...(req.systemInstruction?[{role:"system",content:req.systemInstruction}]:[]), {role:"user",content:req.prompt}]
      const res = await fetch(`https://router.huggingface.co/v1/chat/completions`, {
        redirect: "error",
        method: "POST",
        headers: { "Authorization":`Bearer ${apiKey}`, "Content-Type":"application/json" },
        body: JSON.stringify({ model: cfg.model, messages: hfMessages, max_tokens: req.maxTokens||512, temperature: req.temperature||0.3 }),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 20000),
      })
      if (!res.ok) {
        const errText = await res.text()
        const latency = Date.now() - start
        let ec = `${res.status}`; try { const j=JSON.parse(errText); ec=j.error||ec } catch {}
        diag.push({ provider: providerId, model: cfg.model, event: "failure", httpStatus: res.status, errorCode: ec, errorMessage: errText.slice(0,500), errorBody: errText.slice(0,1000), retryCount, durationMs: latency, promptLen })
        throw new Error(`HuggingFace ${res.status}: ${errText.slice(0,200)}`)
      }
      const data = await res.json() as any
      const text = data.choices?.[0]?.message?.content || ""
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "success", retryCount, durationMs: latency, promptLen, responseLen: text.length })
      return { text, provider: providerId, model: cfg.model, latencyMs: latency }
    }
    throw new Error(`Provider ${providerId} not implemented`)
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e)
    const alreadyLogged = /^\w+ \d{3} \(/.test(errMsg)
    if (!alreadyLogged) {
      const latency = Date.now() - start
      diag.push({ provider: providerId, model: cfg.model, event: "failure", errorCode: e instanceof Error ? (e as Error).name : "Unknown", errorMessage: errMsg.slice(0,500), retryCount, durationMs: latency, promptLen })
    }
    throw e
  }
}

export async function aiGateway(req: AIRequest): Promise<GatewayResult> {
  // Refresh provider registry if needed
  await refreshProviderRegistry()
  
  const providers = getProviders()
  const anyKeyConfigured = providers.some(p => process.env[p.envKey])
  if (!anyKeyConfigured) throw new Error("No AI provider API keys configured in environment")

  // Opportunistic housekeeping: dead entries are removed on every call, so the
  // Map is bounded by live work rather than by process uptime.
  const expired = evictExpiredGatewayCacheEntries()
  if (expired > 0) gwLog(req.jobId, req.agentId, "cache_evicted", { expired })

  const key = cacheKey(req)
  if (!key) {
    // Never cacheable: without a job id there is no safe cache identity.
    gwLog(req.jobId, req.agentId, "cache_skipped_no_job_id", { agentId: req.agentId })
  }
  const cached = key ? cache.get(key) : undefined
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    if (!req.bypassCache) {
      // Replay: emit an explicit event so a replayed answer can never be mistaken
      // for a fresh verification in the logs.
      gwLog(req.jobId, req.agentId, "cache_hit", { ageMs: Date.now() - cached.timestamp, agentId: req.agentId })
      return { ...cached.result, servedFrom: 'cache', cacheAgeMs: Date.now() - cached.timestamp }
    }
    gwLog(req.jobId, req.agentId, "cache_bypassed", { ageMs: Date.now() - cached.timestamp })
  }

  // Delegate to health-aware orchestrator instead of sequential failover
  try {
    const { orchestrate } = await import("./orchestrator")
    const result = await orchestrate(req)
    if (key) {
      cache.set(key, { result, timestamp: Date.now() })
      const bounded = enforceCacheBound()
      if (bounded > 0) gwLog(req.jobId, req.agentId, "cache_evicted", { overCap: bounded })
    }
    try {
      const { logAudit } = await import("./audit/logger")
      await logAudit({ decision: `AI Gateway success via ${result.response.provider}`, evidence:[], model:result.response.model, confidence:null, action:"transport_success", jobId:req.jobId })
    } catch {}
    return { ...result, servedFrom: 'provider', cacheBypassed: Boolean(req.bypassCache), cacheAgeMs: null }
  } catch (e: any) {
    if (e?.diag) {
      gwLog(req.jobId, req.agentId, "all_providers_unhealthy", { error: e.message?.slice(0,200) || "unknown" })
    }
    throw e
  }

}

export async function aiCouncil(
  task: string, prompt: string,
  options: { models?: string[], agentId: string, jobId?: string } = { agentId: "council:generic" }
): Promise<{ consensus: string; confidence: number; disagreements: any[]; provider: ProviderId; fallbackUsed: boolean }> {
  const modelsToUse = options.models || ["gemini","groq","cerebras"]
  const results: { provider: ProviderId; text: string; confidence: number }[] = []
  for (const modelId of modelsToUse.slice(0,2)) {
    try {
      const provider = getProvider(modelId as ProviderId)
      if (!provider) {
        console.warn(`[Council] Provider ${modelId} not found`)
        continue
      }
      const gwResult = await aiGateway({ prompt: task==="profile-transform"?`You are reviewing this profile transformation:\n${prompt}`:prompt, agentId:options.agentId, jobId:options.jobId, temperature:0.3 })
      results.push({ provider: gwResult.response.provider, text: gwResult.response.text, confidence:75 })
    } catch(e) { console.warn(`[Council] ${modelId} failed:`,e) }
  }
  if (results.length===0) throw new Error("All council models failed")
  const hasDisagreement = results.length>=2 && results[0].text.slice(0,100)!==results[1].text.slice(0,100)
  return { consensus:results[0].text, confidence:hasDisagreement?65:85, disagreements:hasDisagreement?[{model:results[1].provider, verdict:"challenge", reason:"Different output than first model"}]:[], provider:results[0].provider, fallbackUsed:results.length<modelsToUse.length }
}
