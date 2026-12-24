import { describe, expect, it } from 'vitest'
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  authErrorMessage,
  confirmationError,
  emailError,
  isPasswordAcceptable,
  passwordError,
  passwordRequirements,
} from '../password'

describe('password policy', () => {
  it('accepts a password with length, a letter and a number', () => {
    expect(isPasswordAcceptable('hunter2024')).toBe(true)
    expect(passwordError('hunter2024')).toBeNull()
  })

  it('rejects short, letterless and numberless passwords with specific copy', () => {
    expect(isPasswordAcceptable('a1')).toBe(false)
    expect(passwordError('a1')).toContain(`at least ${PASSWORD_MIN_LENGTH} characters`)

    expect(passwordError('hunterhunter')).toContain('a number')
    expect(passwordError('1234567890')).toContain('a letter')
  })

  it('rejects whitespace and over-long passwords', () => {
    expect(passwordRequirements('has space1').some((r) => r.id === 'no-whitespace' && !r.met)).toBe(true)
    expect(isPasswordAcceptable('has space1')).toBe(false)

    const tooLong = 'a1'.repeat(PASSWORD_MAX_LENGTH)
    expect(passwordRequirements(tooLong).some((r) => r.id === 'max' && !r.met)).toBe(true)
    expect(isPasswordAcceptable(tooLong)).toBe(false)
  })

  it('never claims an empty password is acceptable', () => {
    expect(isPasswordAcceptable('')).toBe(false)
  })

  it('only reports a confirmation error when the field is filled in', () => {
    expect(confirmationError('hunter2024', '')).toBeNull()
    expect(confirmationError('hunter2024', 'hunter2024')).toBeNull()
    expect(confirmationError('hunter2024', 'hunter2025')).toBe('Both passwords must match.')
  })

  it('validates email shape without accepting obvious junk', () => {
    expect(emailError('')).toBeNull()
    expect(emailError('person@example.com')).toBeNull()
    expect(emailError('person@example')).toContain('valid email')
    expect(emailError('per son@example.com')).toContain('spaces')
  })

  it('maps the auth errors a person actually hits', () => {
    expect(authErrorMessage('Invalid login credentials')?.title).toBe('Email or password is incorrect.')
    expect(authErrorMessage('Email not confirmed')?.hint).toContain('confirmation link')
    expect(authErrorMessage('User already registered')?.title).toContain('already has an account')
    expect(authErrorMessage('Password should be at least 6 characters')?.title).toContain('too short')
    expect(authErrorMessage('For security purposes, you can only request this after 43 seconds')?.title).toContain('Too many attempts')
    // Project-wide mailer quota must not be reported as the user's own abuse.
    expect(authErrorMessage('email rate limit exceeded')?.title).toBe('We cannot send email right now.')
    expect(authErrorMessage('over_email_send_rate_limit')?.hint).toContain('hourly sending limit')
    expect(authErrorMessage('Email address "x@example.com" is invalid')?.title).toContain('looks invalid')
    expect(authErrorMessage('something entirely unexpected')).toBeNull()
  })
})
