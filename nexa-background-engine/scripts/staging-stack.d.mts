/**
 * Type view of the local staging-stack helper so the integration test can mint a
 * throwaway JWT without importing an untyped .mjs module.
 */
export declare function jwt(role: "anon" | "authenticated" | "service_role"): string;
export declare function stackInfo(): {
  bootedAt: string;
  engine: string;
  pgPort: number;
  postgrestPort: number;
  database: string;
  urls: { rest: string };
  migrations: { dir: string; missing?: boolean; files?: { file: string; ok: boolean; error: string | null }[] }[];
};
