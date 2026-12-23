import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";

// Build/deployment provenance for lib/nexa-build-info.ts. GitHub Actions sets
// NEXA_BUILD_COMMIT to ${{ github.sha }}; a local build leaves it empty and
// getCommitSha() returns null (matching the old Vercel-less dev behaviour).
const buildCommit = process.env.NEXA_BUILD_COMMIT ?? "";

export default defineConfig({
  define: {
    __NEXA_BUILD_COMMIT__: JSON.stringify(buildCommit),
  },
  plugins: [
    vinext({
      cache: responseStoreAdapter({ mode: "self-contained" }),
    }),
    cloudflare({
      viteEnvironment: {
        name: "rsc",
        childEnvironments: ["ssr"],
      },
    }),
  ],
});
