'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { humanizeError } from '@/lib/errors'
import { authErrorMessage, emailError } from '@/lib/auth/password'
import { Mail } from 'lucide-react'

/** Requests a password-reset email. Always reports success, so the form
 *  cannot be used to discover which addresses have accounts. */
export function ForgotPasswordForm({ initialEmail = '' }: { initialEmail?: string }) {
  const [email, setEmail] = useState(initialEmail)
  const [pending, setPending] = useState(false)
  const [sent, setSent] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorHint, setErrorHint] = useState<string | null>(null)
  const [issue, setIssue] = useState<string | null>(null)

  useEffect(() => {
    setEmail(initialEmail)
  }, [initialEmail])

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const bad = emailError(email)
    setIssue(bad)
    if (bad || !email.trim()) return
    setPending(true)
    setErrorMsg(null)
    setErrorHint(null)
    const supabase = createClient()
    const redirect = new URL('/auth/callback', window.location.origin)
    redirect.searchParams.set('next', '/reset-password')
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: redirect.toString() })
    setPending(false)
    if (error) {
      const mapped = authErrorMessage(error.message)
      if (mapped) {
        setErrorMsg(mapped.title)
        setErrorHint(mapped.hint ?? null)
      } else {
        const m = humanizeError(error, 'auth')
        setErrorMsg(m.title)
        setErrorHint(m.hint ?? null)
      }
      return
    }
    setSent(true)
  }

  if (sent) {
    return (
      <div className="space-y-3 rounded-lg border border-border/70 bg-card p-5">
        <div className="flex h-10 w-10 items-center justify-center rounded-full border border-accent/30 bg-accent/10">
          <Mail className="h-4 w-4 text-accent" aria-hidden />
        </div>
        <p className="text-sm font-medium text-foreground">Check your email.</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          If an account exists for <span className="text-foreground">{email.trim()}</span>, a password-reset link is on
          its way. It expires in one hour.
        </p>
        <Link href="/sign-in" className="nx-link text-sm">
          Back to sign in
        </Link>
      </div>
    )
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <label htmlFor="forgot-email" className="text-xs text-muted-foreground">
          Email
        </label>
        <Input
          id="forgot-email"
          type="email"
          required
          autoComplete="email"
          inputMode="email"
          placeholder="you@example.com"
          value={email}
          disabled={pending}
          onChange={(e) => setEmail(e.target.value)}
          onBlur={() => setIssue(emailError(email))}
          aria-invalid={issue ? true : undefined}
          className="h-11"
        />
        {issue && <p className="text-[12px] text-destructive">{issue}</p>}
      </div>

      {errorMsg && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
          <p className="font-medium leading-tight">{errorMsg}</p>
          {errorHint && <p className="mt-1 text-[13px] leading-relaxed text-destructive/85">{errorHint}</p>}
        </div>
      )}

      <Button type="submit" disabled={pending || !email.trim()} className="h-11 w-full">
        {pending ? (
          <>
            <Spinner className="mr-2 size-4" aria-hidden />
            Sending
          </>
        ) : (
          'Send reset link'
        )}
      </Button>

      <p className="text-xs text-muted-foreground">
        Remembered it?{' '}
        <Link href="/sign-in" className="nx-link">
          Sign in
        </Link>
      </p>
    </form>
  )
}
