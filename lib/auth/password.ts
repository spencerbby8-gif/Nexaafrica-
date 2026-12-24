/**
 * ONE password policy, shared by every surface that sets a password
 * (sign-up, reset, settings) and by the tests.
 *
 * The server is the authority: Supabase enforces its own minimum
 * (currently 6 characters). We ask for more than that on the client so
 * the rules a person sees in the UI are the rules that actually gate the
 * submit button, and so a user never gets a server rejection for
 * something the form could have told them locally.
 *
 * Note the 72-character ceiling: bcrypt (which Supabase Auth uses)
 * truncates beyond 72 bytes, so accepting longer passwords would create
 * two passwords that unlock the same account. Refusing is honest.
 */
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 72

export type PasswordRequirement = {
  id: 'length' | 'letter' | 'number' | 'no-whitespace' | 'max'
  label: string
  met: boolean
}

/**
 * The requirements shown under the field. `no-whitespace` only becomes a
 * visible requirement once it is violated, so the list stays short.
 */
export function passwordRequirements(password: string): PasswordRequirement[] {
  const value = password ?? ''
  const reqs: PasswordRequirement[] = [
    { id: 'length', label: `At least ${PASSWORD_MIN_LENGTH} characters`, met: value.length >= PASSWORD_MIN_LENGTH },
    { id: 'letter', label: 'A letter', met: /[A-Za-z]/.test(value) },
    { id: 'number', label: 'A number', met: /\d/.test(value) },
  ]
  if (/\s/.test(value)) {
    reqs.push({ id: 'no-whitespace', label: 'No spaces', met: false })
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    reqs.push({ id: 'max', label: `At most ${PASSWORD_MAX_LENGTH} characters`, met: false })
  }
  return reqs
}

export function isPasswordAcceptable(password: string): boolean {
  return passwordRequirements(password).every((r) => r.met)
}

/** First unmet requirement, phrased for an inline error. */
export function passwordError(password: string): string | null {
  const unmet = passwordRequirements(password).filter((r) => !r.met)
  if (!unmet.length) return null
  return `Password needs: ${unmet.map((r) => r.label.toLowerCase()).join(', ')}.`
}

/** Confirmation-field error, or null when it matches. */
export function confirmationError(password: string, confirmation: string): string | null {
  if (!confirmation) return null
  if (password !== confirmation) return 'Both passwords must match.'
  return null
}

/** Minimal, dependency-free email shape check (the server does the real one). */
export function emailError(email: string): string | null {
  const value = email.trim()
  if (!value) return null
  if (/\s/.test(value)) return 'An email address cannot contain spaces.'
  if (!/^[^@]+@[^@.]+\.[^@]+$/.test(value)) return 'Enter a valid email address, for example you@example.com.'
  return null
}

/**
 * Maps Supabase Auth errors onto copy a person can act on. Anything not
 * recognised falls through to the app-wide humanizer.
 */
export function authErrorMessage(message: string): { title: string; hint?: string } | null {
  const m = (message || '').toLowerCase()
  if (m.includes('invalid login credentials')) {
    return {
      title: 'Email or password is incorrect.',
      hint: 'Check both fields, or reset your password if you have forgotten it.',
    }
  }
  if (m.includes('email not confirmed')) {
    return {
      title: 'Confirm your email address first.',
      hint: 'We sent you a confirmation link. Use it, then sign in — or resend it below.',
    }
  }
  if (m.includes('user already registered') || m.includes('already been registered')) {
    return {
      title: 'That email already has an account.',
      hint: 'Sign in instead, or reset the password if you have forgotten it.',
    }
  }
  if (m.includes('password should be at least') || m.includes('password is too short')) {
    return {
      title: 'That password is too short.',
      hint: `Use at least ${PASSWORD_MIN_LENGTH} characters with a letter and a number.`,
    }
  }
  if (m.includes('weak password') || m.includes('password is too weak')) {
    return { title: 'That password is too weak.', hint: 'Use a longer password with letters and numbers.' }
  }
  if (m.includes('signups not allowed') || m.includes('signup is disabled')) {
    return { title: 'New sign-ups are closed right now.', hint: 'Please try again later or contact support.' }
  }
  // Project-wide mailer quota, NOT per-user abuse: the shared Supabase mailer
  // allows 2 emails per hour, and every signup/confirmation/reset draws from it.
  // Telling the person to "wait a minute" here would be a lie.
  if (m.includes('over_email_send_rate_limit') || m.includes('email rate limit exceeded')) {
    return {
      title: 'We cannot send email right now.',
      hint: 'Our email provider is at its hourly sending limit. Try again in a few minutes, or continue with Google.',
    }
  }
  if (m.includes('email_address_invalid') || (m.includes('email address') && m.includes('invalid'))) {
    return {
      title: 'That email address looks invalid.',
      hint: 'Check for typos — the part after @ has to be a real domain.',
    }
  }
  if (m.includes('security purposes') || m.includes('rate limit') || m.includes('too many requests')) {
    return {
      title: 'Too many attempts.',
      hint: 'Wait a minute before trying again. This limit protects your account.',
    }
  }
  if (m.includes('token has expired') || m.includes('invalid token') || m.includes('expired')) {
    return {
      title: 'That link has expired.',
      hint: 'Request a new one and use it within the hour.',
    }
  }
  return null
}
