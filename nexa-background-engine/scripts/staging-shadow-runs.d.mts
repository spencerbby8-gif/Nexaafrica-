// Hand-written declarations for scripts/staging-shadow-runs.mjs, following the repo's existing
// pattern (staging-stack.d.mts, parity-normalise.d.mts). Without this file,
// `npm run typecheck`'s second pass (tsconfig.test.json) fails the import in
// test/unit/staging-shadow-runs.test.ts with TS7016, because the script is JavaScript and the
// test config does not enable allowJs.
//
// Keep this in sync with the exports. It is types only: the behaviour is tested by
// test/unit/staging-shadow-runs.test.ts against the real module.
export declare const DEFAULT_ACCOUNT: string;
export declare const ALL_SOURCES: readonly string[];

export interface ShadowRun {
  status: string;
  output?: Record<string, unknown> | null;
  expectedBuildId?: string;
  error?: string;
}

export declare function scriptNameFor(envName: string): string | null;
export declare function instancesPath(account: string, workflow: string): string;
export declare function instancePath(account: string, workflow: string, id: string): string;
export declare function triggerBody(source: string): { params: Record<string, string> };
export declare function plainTextBindings(settings: unknown): Record<string, string>;
export declare function persistenceHazard(vars: Record<string, string | undefined>): string | null;
export declare function verdict(run: ShadowRun): string;
