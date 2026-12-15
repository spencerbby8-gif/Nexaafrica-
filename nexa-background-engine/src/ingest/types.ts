// Minimal type subset of the app's lib/types.ts, ported verbatim so the
// Worker copies of normalize/validate/intelligence typecheck standalone.

export type EmploymentType =
  | 'full_time'
  | 'part_time'
  | 'contract'
  | 'freelance'
  | 'consultant'
  | 'temporary'
  | 'internship'
  | 'unknown'

export type Eligibility = 'explicit' | 'likely' | 'restricted' | 'unknown'
