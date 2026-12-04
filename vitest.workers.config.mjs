import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const smtpProbeUnavailable = () =>
  new Response("SMTP probe is unavailable in the coordination test pool", {
    status: 503,
  });

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc",
          environment: "processor",
        },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
          serviceBindings: {
            SMTP_PROBE: smtpProbeUnavailable,
          },
        },
      }),
    ],
    test: {
      include: ["test/coordination/**/*.test.ts"],
    },
  };
});
