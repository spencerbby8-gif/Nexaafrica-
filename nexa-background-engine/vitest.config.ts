import { defineConfig } from "vitest/config";

export default defineConfig({
  // Isolate from the parent (Next.js) project's postcss/tailwind config.
  css: { postcss: { plugins: [] } },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    testTimeout: 15000,
  },
});
