import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./test/coordination/authenticated-api-rate-limiter.worker.ts",
      miniflare: {
        durableObjects: {
          AUTHENTICATED_API_RATE_LIMITER: {
            className: "AuthenticatedApiRateLimiter",
            useSQLite: true,
          },
        },
      },
    }),
  ],
  test: {
    include: ["test/coordination/authenticated-api-rate-limiter.workers.ts"],
  },
});
