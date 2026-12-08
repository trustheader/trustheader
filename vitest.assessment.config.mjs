import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": path.resolve(configDirectory, "test/support/cloudflare-workers.js"),
    },
  },
  test: {
    include: ["test/assessment/**/*.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
