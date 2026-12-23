// Filter BEFORE taking the top N and reserving any provider budget.
export function providerAvailable(provider: { id: string; envKey: string; enabled: boolean }, env: Record<string,string|undefined> = process.env) {
  return provider.enabled && !!env[provider.envKey]?.trim() &&
    (provider.id !== 'cloudflare' || !!env.CLOUDFLARE_ACCOUNT_ID?.trim())
}
