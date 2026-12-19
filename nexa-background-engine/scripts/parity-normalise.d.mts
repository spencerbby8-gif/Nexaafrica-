/**
 * Types for scripts/parity-normalise.mjs so the unit test can import it under
 * checkJs/strict without an implicit-any. tsconfig only includes the src TypeScript
 * sources, so scripts written as .mjs are reachable from tests only through
 * declarations — the same arrangement as staging-stack.d.mts.
 */

/** Collapse every run of whitespace to one space and trim. */
export declare function norm(v: unknown): string;

/** norm(), then sort the elements of every ARRAY[...] list (order is not semantic). */
export declare function canon(v: unknown): string;
