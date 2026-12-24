'use client'

import { useId, useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { passwordRequirements } from '@/lib/auth/password'
import { cn } from '@/lib/utils'

interface Props {
  /** Explicit input id so a caller-rendered <label htmlFor> targets this field. */
  id?: string
  label: string
  value: string
  onChange: (value: string) => void
  autoComplete: 'new-password' | 'current-password'
  error?: string | null
  /** Show the live requirements checklist (sign-up / reset, not sign-in). */
  showRequirements?: boolean
  disabled?: boolean
  name?: string
  placeholder?: string
}

/**
 * Password input with a visibility toggle, inline validation state and the
 * requirements checklist.
 *
 * The toggle is a real button with an accessible name that changes with
 * state, and the requirements are wired to the input through
 * aria-describedby so a screen reader hears the rules while typing.
 */
export function PasswordField({
  label,
  id: idProp,
  value,
  onChange,
  autoComplete,
  error,
  showRequirements = false,
  disabled,
  name,
  placeholder,
}: Props) {
  const generatedId = useId()
  // A caller that renders its own <label> (e.g. sign-in, with a "Forgot password?"
  // link beside it) must be able to point that label at this input. Without an
  // explicit id the label's htmlFor referenced a generated id that the caller
  // never had, so the field was labelled by nothing.
  const id = idProp ?? generatedId
  const [visible, setVisible] = useState(false)
  const reqs = passwordRequirements(value)
  const hintId = `${id}-hint`
  const errorId = `${id}-error`
  const describedBy = [showRequirements ? hintId : null, error ? errorId : null].filter(Boolean).join(' ')

  return (
    <div className="space-y-1.5">
      {label ? (
        <label htmlFor={id} className="text-xs text-muted-foreground">
          {label}
        </label>
      ) : null}
      <div className="relative">
        <Input
          id={id}
          name={name}
          type={visible ? 'text' : 'password'}
          autoComplete={autoComplete}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
          className="h-11 pr-11"
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-pressed={visible}
          className="absolute inset-y-0 right-0 grid w-11 place-items-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded-r-md"
          tabIndex={disabled ? -1 : 0}
        >
          {visible ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </button>
      </div>

      {showRequirements && (
        <ul id={hintId} className="mt-1 grid grid-cols-1 gap-x-3 gap-y-0.5 text-[11px] leading-relaxed sm:grid-cols-2">
          {reqs.map((r) => (
            <li
              key={r.id}
              className={cn('flex items-center gap-1.5', r.met ? 'text-accent' : 'text-muted-foreground')}
            >
              <span aria-hidden className="text-[10px]">
                {r.met ? '✓' : '•'}
              </span>
              <span>{r.label}</span>
              <span className="sr-only">{r.met ? '(met)' : '(not met yet)'}</span>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <p id={errorId} className="text-[12px] leading-relaxed text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
