/**
 * Every provider credential the gateway can be dispatched with.
 * Keep in sync with `envKey` in lib/ai/registry/providers.json / providers/*.ts —
 * `lib/__tests__/provider-env.test.ts` fails if a provider is added without a
 * matching entry here, so "no provider key configured" diagnostics cannot drift
 * out of date.
 */
export const PROVIDER_ENV_KEYS = [
  'ANTIGRAVITY_API_KEY',
  'CEREBRAS_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'COHERE_API_KEY',
  'FREEROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GEMINI_API_KEY_BACKUP',
  'GITHUB_MODELS_TOKEN',
  'GROQ_API_KEY',
  'HUGGINGFACE_API_KEY',
  'LLM7_API_KEY',
  'MISTRAL_API_KEY',
  'MISTRAL_API_KEY_BACKUP',
  'NVIDIA_API_KEY',
  'OPENROUTER_API_KEY',
] as const
