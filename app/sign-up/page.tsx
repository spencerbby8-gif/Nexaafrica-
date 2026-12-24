import type { Metadata } from 'next'
import Link from 'next/link'
import { SiteShell } from '@/components/site-shell'
import { SignUpForm } from '@/components/auth/sign-up-form'
import { Logo } from '@/components/logo'

export const metadata: Metadata = {
  title: 'Create your account',
  description: 'Create a Nexa account with your email and a password to save roles and build a verified profile.',
  robots: { index: false, follow: false },
}

export default async function SignUpPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams
  return (
    <SiteShell>
      <div className="mx-auto flex min-h-[calc(100vh-3.5rem)] w-full max-w-md flex-col justify-center px-4 py-12 sm:px-6">
        <div className="lg:hidden">
          <Logo />
        </div>
        <h1 className="mt-6 text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
          Create your account
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Email and password. We&apos;ll send one confirmation link to verify the address.
        </p>
        <div className="mt-8">
          <SignUpForm next={next ?? null} />
        </div>
        <p className="mt-8 text-[11px] leading-relaxed text-muted-foreground">
          Prefer not to set a password? Use a magic link or Google on the{' '}
          <Link href="/sign-in" className="nx-link">
            sign-in page
          </Link>
          .
        </p>
      </div>
    </SiteShell>
  )
}
