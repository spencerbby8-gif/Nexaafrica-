'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/button'
import { PasswordField } from '@/components/auth/password-field'
import { Spinner } from '@/components/ui/spinner'
import { humanizeError } from '@/lib/errors'
import { authErrorMessage, confirmationError, isPasswordAcceptable, passwordError } from '@/lib/auth/password'

type Session = 'checking' | 'ready' | 'missing'

/** Sets a new password for the session created by the emailed reset link. */
export function ResetPasswordForm() {
  const [session, setSession] = useState<Session>('checking')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [touched, setTouched] = useState(false)
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorHint, setErrorHint] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    supabase.auth.getUser().then(({ data }) => {
      if (cancelled) return
      setSession(data?.user ? 'ready' : 'missing')
    })
    return () => {
      cancelled = true
    }
  }, [])

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setTouched(true)
    if (!isPasswordAcceptable(password) || password !== confirmation) return
    setPending(true)
    setErrorMsg(null)
    setErrorHint(null)
    const supabase = createClient()
    const { error } = await supabase.auth.updateUser({ password })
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
    setDone(true)
  }

  if (session === 'checking') {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" aria-hidden />
        Checking your reset link…
      </div>
    )
  }

  if (session === 'missing') {
    return (
      <div className="space-y-2 rounded-lg border border-border/70 bg-card p-5">
        <p className="text-sm font-medium text-foreground">This reset link is no longer valid.</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Reset links expire after one hour and can only be used once. Request a fresh one to continue.
        </p>
        <Link href="/forgot-password" className="nx-link text-sm">
          Request a new link
        </Link>
      </div>
    )
  }

  if (done) {
    return (
      <div className="space-y-2 rounded-lg border border-border/70 bg-card p-5">
        <p className="text-sm font-medium text-foreground">Password updated.</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          You are signed in on this device. Use the new password next time you sign in.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link href="/profile" className="nx-link text-sm">
            Go to your profile
          </Link>
          <Link href="/jobs" className="nx-link text-sm">
            Browse jobs
          </Link>
        </div>
      </div>
    )
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <PasswordField
        label="New password"
        value={password}
        onChange={setPassword}
        autoComplete="new-password"
        showRequirements
        disabled={pending}
        error={touched ? passwordError(password) : null}
        placeholder="New password"
      />
      <PasswordField
        label="Confirm new password"
        value={confirmation}
        onChange={setConfirmation}
        autoComplete="new-password"
        disabled={pending}
        error={touched ? confirmationError(password, confirmation) : null}
        placeholder="Repeat the new password"
      />

      {errorMsg && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
          <p className="font-medium leading-tight">{errorMsg}</p>
          {errorHint && <p className="mt-1 text-[13px] leading-relaxed text-destructive/85">{errorHint}</p>}
        </div>
      )}

      <Button type="submit" disabled={pending || !password || !confirmation} className="h-11 w-full">
        {pending ? (
          <>
            <Spinner className="mr-2 size-4" aria-hidden />
            Saving
          </>
        ) : (
          'Set new password'
        )}
      </Button>
    </form>
  )
}
