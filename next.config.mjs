// Preview is credential-free unless an isolated project is explicitly pinned.
// Validate both server and browser variables before Next embeds public values.
// Cloudflare migration: the isolated-deployment gate is driven by
// NEXA_DEPLOYMENT_ENV (set per Worker in cloudflare.config.ts) instead of the
// Vercel-injected VERCEL_ENV. `staging` and `preview` are the isolated bucket;
// see lib/nexa-env.ts for the runtime twin. VERCEL_ENV remains accepted only
// as a legacy alias so an old Vercel build keeps its original safety check.
const deployEnv = (process.env.NEXA_DEPLOYMENT_ENV || process.env.VERCEL_ENV || '').toLowerCase()
if (deployEnv === 'preview' || deployEnv === 'staging') {
  const production = 'ydjnobnddcevbwytdvyw'
  const ref = process.env.NEXA_PREVIEW_SUPABASE_REF || 'kvqldixbjdtrdfsxbdgz'
  const urls = [process.env.SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_URL].filter(Boolean)
  // Preview uses the staging project's legacy JWTs. Opaque credentials cannot
  // prove project identity, so do not embed them in a preview deployment.
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || !/^(NEXT_PUBLIC_)?SUPABASE_.*KEY$/.test(key)) continue
    const role = key === 'SUPABASE_SERVICE_ROLE_KEY' ? 'service_role' : 'anon'
    try {
      const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString())
      if (claims.ref !== ref || claims.role !== role) throw new Error()
    } catch {
      throw new Error(`Preview credential does not match isolated project or role: ${key}`)
    }
  }
  const hasKeys = Object.entries(process.env).some(([k,v]) => !!v && /^(NEXT_PUBLIC_)?SUPABASE_/.test(k))
  if (Object.entries(process.env).some(([k,v]) => !!v && /^(POSTGRES_|DATABASE_URL$)/.test(k)) ||
      (hasKeys && (!/^[a-z0-9]{20}$/.test(ref) || ref === production || !urls.length ||
       urls.some(url => url !== `https://${ref}.supabase.co`)))) {
    throw new Error('Preview requires isolated Supabase credentials and no direct database connection')
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  typescript: {
    // SEO God Mode: never suppress type drift — drift must fail the build
    ignoreBuildErrors: false,
  },
  images: {
    // Enable Next image optimization for Core Web Vitals LCP
    unoptimized: false,
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
      { protocol: 'https', hostname: '**' },
      { protocol: 'http', hostname: '**' },
    ],
  },
  compress: true,
  poweredByHeader: false,
  // Keep rewrites/redirects explicit for canonical SEO
  async redirects() {
    return [{ source: '/sitemap.xml', destination: '/sitemaps.xml', permanent: true }]
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ]
  },
}

export default nextConfig
