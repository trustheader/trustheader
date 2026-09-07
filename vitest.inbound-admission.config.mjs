import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./test/workers/inbound-admission-worker.ts",
      miniflare: {
        durableObjects: {
          INBOUND_ADMISSION_STATE: {
            className: "InboundAdmissionState",
            useSQLite: true,
          },
        },
      },
    }),
  ],
  test: {
    include: [
      "test/ingest/inbound/admission-state.workers.ts",
      "test/ingest/inbound/admission-wave48.workers.ts",
    ],
  },
});
