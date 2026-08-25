import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/integrations/chat/wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/integrations/chat/chat-thread-state.workers.ts"],
  },
});
