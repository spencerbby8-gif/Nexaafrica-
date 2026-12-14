import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// The differential parity tests import the parent app's own modules
// (../lib/ingest/normalize.ts, ../lib/intelligence.ts, ...) as the Node
// reference implementation. Those files use `@/*` path aliases and runtime
// `require('he')` / `require('node-html-parser')` calls. In worker CI only
// this package's node_modules is installed, so the app module's bare `require`
// would fail to resolve and silently fall back to its regex path — a different
// code path than production. This tiny test-only transform anchors `require`
// to THIS package (same pinned versions: he 1.2.0, node-html-parser 9.0.0,
// entities 8.0.0), so the reference module executes its real parser path.
function appRequireShim() {
  const anchor = path.join(here, "package.json");
  return {
    name: "nexa-app-require-shim",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const clean = id.split("?")[0];
      if (!clean.includes("/lib/") || clean.includes("/nexa-background-engine/")) return null;
      if (!/\brequire\s*\(/.test(code)) return null;
      const banner =
        `import { createRequire as __nexaCreateRequire } from "node:module";\n` +
        `const require = __nexaCreateRequire(${JSON.stringify(anchor)});\n`;
      return { code: banner + code, map: null };
    },
  };
}

export default defineConfig({
  // Isolate from the parent (Next.js) project's postcss/tailwind config.
  css: { postcss: { plugins: [] } },
  plugins: [appRequireShim()],
  resolve: {
    alias: {
      // The parent app's modules import through its `@/*` path alias; resolve
      // them for the differential parity tests that load app source directly.
      "@": path.resolve(here, ".."),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    testTimeout: 60000,
  },
});
