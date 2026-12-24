import type { Metadata } from 'next'
import { SiteShell } from '@/components/site-shell'
import { ForgotPasswordForm } from '@/components/auth/forgot-password-form'
import { Logo } from '@/components/logo'

export const metadata: Metadata = {
  title: 'Reset your password',
  robots: { index: false, follow: false },
}

export default async function ForgotPasswordPage({ searchParams }: { searchParams: Promise<{ email?: string }> }) {
  const { email } = await searchParams
  return (
    <SiteShell>
      <div className="mx-auto flex min-h-[calc(100vh-3.5rem)] w-full max-w-md flex-col justify-center px-4 py-12 sm:px-6">
        <div className="lg:hidden">
          <Logo />
        </div>
        <h1 className="mt-6 text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
          Reset your password
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Enter your email and we&apos;ll send a link to set a new password.
        </p>
        <div className="mt-8">
          <ForgotPasswordForm initialEmail={email ?? ''} />
        </div>
      </div>
    </SiteShell>
  )
}
