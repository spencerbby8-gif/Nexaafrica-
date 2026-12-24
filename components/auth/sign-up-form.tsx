'use client'

import { useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { PasswordField } from '@/components/auth/password-field'
import { humanizeError } from '@/lib/errors'
import {
  authErrorMessage,
  confirmationError,
  emailError,
  isPasswordAcceptable,
  passwordError,
} from '@/lib/auth/password'
import { Mail } from 'lucide-react'

interface Props {
  next?: string | null
}

type Status = 'idle' | 'sent' | 'confirm-existing'

/**
 * Email + password registration.
 *
 * Three things this form must get right, and why:
 *  - It validates locally *before* submitting, so a short password or a
 *    mismatch never costs a round-trip or a rate-limit tick.
 *  - Supabase deliberately answers an existing address with a success
 *    shape and `identities: []` (account-enumeration protection). We
 *    detect that and point the person at sign-in instead of pretending
 *    a new account was created.
 *  - With email confirmation on, "success" means *check your inbox*, not
 *    "you are signed in" — the copy says exactly that.
 */
export function SignUpForm({ next }: Props) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [touched, setTouched] = useState<{ email?: boolean; password?: boolean; confirmation?: boolean }>({})
  const [pending, setPending] = useState(false)
  const [status, setStatus] = useState<Status>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorHint, setErrorHint] = useState<string | null>(null)
  const [resent, setResent] = useState(false)

  const emailIssue = touched.email ? emailError(email) : null
  const passwordIssue = touched.password ? passwordError(password) : null
  const confirmationIssue = touched.confirmation ? confirmationError(password, confirmation) : null
  const canSubmit =
    !pending &&
    !!email.trim() &&
    !emailError(email) &&
    isPasswordAcceptable(password) &&
    password === confirmation

  const surfaceError = (e: unknown) => {
    const raw = (e as { message?: string })?.message ?? ''
    const mapped = authErrorMessage(raw)
    if (mapped) {
      setErrorMsg(mapped.title)
      setErrorHint(mapped.hint ?? null)
    } else {
      const m = humanizeError(e, 'auth')
      setErrorMsg(m.title)
      setErrorHint(m.hint ?? null)
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setTouched({ email: true, password: true, confirmation: true })
    setErrorMsg(null)
    setErrorHint(null)
    if (emailError(email) || !isPasswordAcceptable(password) || password !== confirmation) return

    setPending(true)
    const supabase = createClient()
    const callback = new URL('/auth/callback', window.location.origin)
    if (next) callback.searchParams.set('next', next)
    const { data, error } = await supabase.auth.signUp({
      email: email.trim(),
      password,
      options: { emailRedirectTo: callback.toString() },
    })
    setPending(false)

    if (error) {
      surfaceError(error)
      return
    }
    // Existing address: Supabase returns a user with no identities.
    if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      setStatus('confirm-existing')
      return
    }
    setStatus('sent')
  }

  async function resend() {
    setPending(true)
    const supabase = createClient()
    const callback = new URL('/auth/callback', window.location.origin)
    if (next) callback.searchParams.set('next', next)
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: email.trim(),
      options: { emailRedirectTo: callback.toString() },
    })
    setPending(false)
    if (error) surfaceError(error)
    else setResent(true)
  }

  if (status === 'sent' || status === 'confirm-existing') {
    return (
      <div className="space-y-3 rounded-lg border border-border/70 bg-card p-5">
        <div className="flex h-10 w-10 items-center justify-center rounded-full border border-accent/30 bg-accent/10">
          <Mail className="h-4 w-4 text-accent" aria-hidden />
        </div>
        {status === 'sent' ? (
          <>
            <div>
              <p className="text-sm font-medium text-foreground">Confirm your email to finish signing up.</p>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                We sent a confirmation link to <span className="text-foreground">{email.trim()}</span>. Open it on this
                device and you&apos;ll be signed in. Until you confirm, sign-in with this password is blocked.
              </p>
            </div>
            <Button type="button" variant="outline" className="h-10 w-full bg-transparent" onClick={resend} disabled={pending || resent}>
              {resent ? 'Confirmation email sent again' : pending ? 'Sending…' : 'Resend confirmation email'}
            </Button>
          </>
        ) : (
          <div>
            <p className="text-sm font-medium text-foreground">That email already has an account.</p>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              Sign in instead, or reset the password if you have forgotten it. We did not create a second account.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link href="/sign-in" className="nx-link text-sm">
                Sign in
              </Link>
              <Link href={`/forgot-password${email.trim() ? `?email=${encodeURIComponent(email.trim())}` : ''}`} className="nx-link text-sm">
                Reset password
              </Link>
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <label htmlFor="signup-email" className="text-xs text-muted-foreground">
          Email
        </label>
        <Input
          id="signup-email"
          type="email"
          required
          autoComplete="email"
          inputMode="email"
          placeholder="you@example.com"
          value={email}
          disabled={pending}
          onChange={(e) => setEmail(e.target.value)}
          onBlur={() => setTouched((t) => ({ ...t, email: true }))}
          aria-invalid={emailIssue ? true : undefined}
          aria-describedby={emailIssue ? 'signup-email-error' : undefined}
          className="h-11"
        />
        {emailIssue && (
          <p id="signup-email-error" className="text-[12px] text-destructive">
            {emailIssue}
          </p>
        )}
      </div>

      <PasswordField
        label="Password"
        name="new-password"
        value={password}
        onChange={setPassword}
        autoComplete="new-password"
        showRequirements
        disabled={pending}
        error={passwordIssue}
        placeholder="Create a password"
      />

      <PasswordField
        label="Confirm password"
        name="confirm-password"
        value={confirmation}
        onChange={setConfirmation}
        autoComplete="new-password"
        disabled={pending}
        error={confirmationIssue}
        placeholder="Repeat your password"
      />

      {errorMsg && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
          <p className="font-medium leading-tight">{errorMsg}</p>
          {errorHint && <p className="mt-1 text-[13px] leading-relaxed text-destructive/85">{errorHint}</p>}
        </div>
      )}

      <Button type="submit" disabled={!canSubmit} className="h-11 w-full">
        {pending ? (
          <>
            <Spinner className="mr-2 size-4" aria-hidden />
            Creating account
          </>
        ) : (
          'Create account'
        )}
      </Button>

      <p className="text-xs text-muted-foreground">
        Already have an account?{' '}
        <Link href="/sign-in" className="nx-link">
          Sign in
        </Link>
      </p>
    </form>
  )
}
