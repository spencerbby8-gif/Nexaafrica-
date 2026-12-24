'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { PasswordField } from '@/components/auth/password-field'
import { humanizeError } from '@/lib/errors'
import { authErrorMessage, emailError } from '@/lib/auth/password'
import { Mail } from 'lucide-react'

interface Props {
  next?: string | null
}

type Method = 'password' | 'link'

/**
 * Sign in with email + password, a magic link, or Google.
 *
 * Password is the default because it is what most people reach for; the
 * magic link stays one click away for anyone who never set a password
 * (accounts created before this form existed).
 */
export function SignInForm({ next }: Props) {
  const params = useSearchParams()
  const nextParam = next ?? params.get('next')
  const [method, setMethod] = useState<Method>('password')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [pending, startTransition] = useTransition()
  const [passwordPending, setPasswordPending] = useState(false)
  const [googleLoading, setGoogleLoading] = useState(false)
  const [status, setStatus] = useState<'idle' | 'sent' | 'error'>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorHint, setErrorHint] = useState<string | null>(null)
  const [needsConfirmation, setNeedsConfirmation] = useState(false)
  const [resent, setResent] = useState(false)
  const [emailIssue, setEmailIssue] = useState<string | null>(null)

  const callbackUrl = () => {
    const url = new URL('/auth/callback', window.location.origin)
    if (nextParam) url.searchParams.set('next', nextParam)
    return url.toString()
  }

  const surfaceError = (e: unknown) => {
    const raw = (e as { message?: string })?.message ?? ''
    const mapped = authErrorMessage(raw)
    setNeedsConfirmation(raw.toLowerCase().includes('email not confirmed'))
    if (mapped) {
      setErrorMsg(mapped.title)
      setErrorHint(mapped.hint ?? null)
    } else {
      const m = humanizeError(e, 'auth')
      setErrorMsg(m.title)
      setErrorHint(m.hint ?? null)
    }
    setStatus('error')
  }

  async function signInWithGoogle() {
    setErrorMsg(null)
    setErrorHint(null)
    setGoogleLoading(true)
    const supabase = createClient()
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: callbackUrl() },
    })
    if (error) {
      setGoogleLoading(false)
      surfaceError(error)
    }
  }

  async function signInWithPassword(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const bad = emailError(email)
    setEmailIssue(bad)
    if (bad || !email.trim() || !password) return
    setErrorMsg(null)
    setErrorHint(null)
    setNeedsConfirmation(false)
    setResent(false)
    setPasswordPending(true)
    const supabase = createClient()
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    if (error) {
      setPasswordPending(false)
      surfaceError(error)
      return
    }
    // Full navigation so the server picks up the new session cookies.
    window.location.assign(nextParam && nextParam.startsWith('/') ? nextParam : '/profile')
  }

  function sendMagicLink(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const bad = emailError(email)
    setEmailIssue(bad)
    if (bad) return
    setErrorMsg(null)
    setErrorHint(null)
    startTransition(async () => {
      const supabase = createClient()
      const { error } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo: callbackUrl() },
      })
      if (error) surfaceError(error)
      else setStatus('sent')
    })
  }

  async function resendConfirmation() {
    setResent(false)
    const supabase = createClient()
    const { error } = await supabase.auth.resend({ type: 'signup', email: email.trim(), options: { emailRedirectTo: callbackUrl() } })
    if (error) surfaceError(error)
    else setResent(true)
  }

  if (status === 'sent') {
    return (
      <div className="space-y-3 rounded-lg border border-border/70 bg-card p-5">
        <div className="flex h-10 w-10 items-center justify-center rounded-full border border-accent/30 bg-accent/10">
          <Mail className="h-4 w-4 text-accent" aria-hidden />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">Check your email.</p>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            We sent a sign-in link to <span className="text-foreground">{email.trim()}</span>. Open it on{' '}
            <span className="text-foreground">this device</span> to continue. The link expires in 60 minutes.
          </p>
        </div>
        <button type="button" className="nx-link text-xs" onClick={() => { setStatus('idle'); setMethod('password') }}>
          Use a password instead
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <Button
        type="button"
        variant="outline"
        className="h-11 w-full justify-center bg-transparent"
        onClick={signInWithGoogle}
        disabled={googleLoading}
      >
        {googleLoading ? (
          <>
            <Spinner className="mr-2 size-4" aria-hidden />
            Redirecting to Google
          </>
        ) : (
          'Continue with Google'
        )}
      </Button>

      <div className="flex items-center gap-3 text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
        <span className="h-px flex-1 bg-border/60" />
        or
        <span className="h-px flex-1 bg-border/60" />
      </div>

      <div role="tablist" aria-label="Sign-in method" className="grid grid-cols-2 gap-1 rounded-md border border-border/60 p-1">
        {(['password', 'link'] as Method[]).map((m) => (
          <button
            key={m}
            role="tab"
            type="button"
            aria-selected={method === m}
            onClick={() => { setMethod(m); setErrorMsg(null); setErrorHint(null) }}
            className={
              'h-9 rounded-sm text-xs font-medium transition-colors ' +
              (method === m ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')
            }
          >
            {m === 'password' ? 'Password' : 'Email link'}
          </button>
        ))}
      </div>

      {method === 'password' ? (
        <form onSubmit={signInWithPassword} className="space-y-2" noValidate>
          <label htmlFor="email" className="text-xs text-muted-foreground">
            Email
          </label>
          <Input
            id="email"
            type="email"
            required
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={() => setEmailIssue(emailError(email))}
            aria-invalid={emailIssue ? true : undefined}
            className="h-11"
          />
          {emailIssue && <p className="text-[12px] text-destructive">{emailIssue}</p>}

          <div className="flex items-center justify-between pt-1">
            <label htmlFor="password" className="text-xs text-muted-foreground">
              Password
            </label>
            <Link href={`/forgot-password${email.trim() ? `?email=${encodeURIComponent(email.trim())}` : ''}`} className="nx-link text-[11px]">
              Forgot password?
            </Link>
          </div>
          <PasswordField
            label=""
            id="password"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            disabled={passwordPending}
            placeholder="Your password"
          />

          <Button type="submit" disabled={passwordPending || !email.trim() || !password} className="h-11 w-full">
            {passwordPending ? (
              <>
                <Spinner className="mr-2 size-4" aria-hidden />
                Signing in
              </>
            ) : (
              'Sign in'
            )}
          </Button>
          <p className="text-xs text-muted-foreground">
            New here?{' '}
            <Link href="/sign-up" className="nx-link">
              Create an account
            </Link>
          </p>
        </form>
      ) : (
        <form onSubmit={sendMagicLink} className="space-y-2" noValidate>
          <label htmlFor="email" className="text-xs text-muted-foreground">
            Email
          </label>
          <Input
            id="email"
            type="email"
            required
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={() => setEmailIssue(emailError(email))}
            aria-invalid={emailIssue ? true : undefined}
            className="h-11"
          />
          {emailIssue && <p className="text-[12px] text-destructive">{emailIssue}</p>}
          <Button type="submit" disabled={pending || !email.trim()} className="h-11 w-full">
            {pending ? (
              <>
                <Spinner className="mr-2 size-4" aria-hidden />
                Sending link
              </>
            ) : (
              'Send sign-in link'
            )}
          </Button>
          <p className="text-xs text-muted-foreground">
            No password needed. Best if you signed up before passwords existed.
          </p>
        </form>
      )}

      {errorMsg && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
          <p className="font-medium leading-tight">{errorMsg}</p>
          {errorHint && <p className="mt-1 text-[13px] leading-relaxed text-destructive/85">{errorHint}</p>}
          {needsConfirmation && (
            <button type="button" onClick={resendConfirmation} className="nx-link mt-2 text-[12px]">
              {resent ? 'Confirmation email sent again' : 'Resend confirmation email'}
            </button>
          )}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        By continuing you agree to our terms. We never share your email.
      </p>
    </div>
  )
}
