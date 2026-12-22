import { DatabaseSync } from "node:sqlite";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

import { copyStatements, replayMigrations } from "./test/support/migrations.ts";

const smtpProbeUnavailable = () =>
  new Response("SMTP probe is unavailable in the coordination test pool", {
    status: 503,
  });

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const migrated = new DatabaseSync(":memory:");
  replayMigrations(migrated);
  const schema = copyStatements(migrated);
  migrated.close();

  return {
    plugins: [
      cloudflareTest({
        main: "./test/coordination/processor.worker.ts",
        wrangler: {
          configPath: "./wrangler.jsonc",
          environment: "processor",
        },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_SCHEMA: schema,
            OTLP_DEPLOYMENT_RUN_ID: "101.1",
            OTLP_EXPORT_ENDPOINT: "",
          },
          durableObjects: {
            RELEASE_PROOF_STATE: { className: "ReleaseProofState", useSQLite: true },
          },
          ratelimits: {
            TLSRPT_RATE_LIMITER: { namespace_id: "1001", simple: { limit: 100, period: 60 } },
          },
          serviceBindings: {
            SMTP_PROBE: smtpProbeUnavailable,
            PENDING_CHANGE_DETECTOR: () => new Response(null, { status: 503 }),
          },
        },
      }),
    ],
    test: {
      include: ["test/coordination/**/*.test.ts"],
    },
  };
});
