// Preview is credential-free unless an isolated project is explicitly pinned.
// Validate both server and browser variables before Next embeds public values.
if (process.env.VERCEL_ENV === 'preview') {
  const production = 'ydjnobnddcevbwytdvyw'
  const ref = process.env.NEXA_PREVIEW_SUPABASE_REF || ''
  const urls = [process.env.SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_URL].filter(Boolean)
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
