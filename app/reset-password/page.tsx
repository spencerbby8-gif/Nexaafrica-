import type { Metadata } from 'next'
import { SiteShell } from '@/components/site-shell'
import { ResetPasswordForm } from '@/components/auth/reset-password-form'
import { Logo } from '@/components/logo'

export const metadata: Metadata = {
  title: 'Set a new password',
  robots: { index: false, follow: false },
}

export default function ResetPasswordPage() {
  return (
    <SiteShell>
      <div className="mx-auto flex min-h-[calc(100vh-3.5rem)] w-full max-w-md flex-col justify-center px-4 py-12 sm:px-6">
        <div className="lg:hidden">
          <Logo />
        </div>
        <h1 className="mt-6 text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
          Set a new password
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Choose a password you have not used here before.
        </p>
        <div className="mt-8">
          <ResetPasswordForm />
        </div>
      </div>
    </SiteShell>
  )
}
