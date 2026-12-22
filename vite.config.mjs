import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => ({
  test: { globalSetup: ["test/support/migrated-database-setup.ts"] },
  resolve:
    mode === "test"
      ? {
          alias: {
            "cloudflare:workers": path.resolve(
              configDirectory,
              "test/support/cloudflare-workers.js",
            ),
          },
        }
      : undefined,
  build: {
    // The echarts vendor chunk is ~520 kB raw / ~176 kB gzipped and is loaded
    // only by chart-bearing routes; the entry chunk is ~200 kB. That vendor
    // chunk is expected, not a regression, and the default 500 kB warning fires
    // on it every build. A standing warning is what motivated splitting the
    // package by size, which shipped a broken dashboard. Raise the limit so the
    // warning still means something, rather than silencing it per-chunk.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Keep echarts in ONE chunk. It is a single package whose modules
              // extend each other's classes, so splitting it by size emits chunks
              // that reference a class before its defining chunk has executed.
              // The deployed 17-way split failed at runtime with a minified
              // "TypeError: p is not a constructor" and no chart ever mounted,
              // while every asset still returned 200 — so nothing but a browser
              // catches it. Isolating the package from app code is the win here;
              // subdividing the package is not. Do not reintroduce maxSize.
              name: "echarts",
              test: /node_modules[\\/]echarts[\\/]/,
            },
          ],
        },
      },
    },
  },
  plugins: [
    tailwindcss(),
    ...(mode === "test"
      ? []
      : [
          react(),
          cloudflare({
            configPath: "scripts/dev/config/app.jsonc",
            remoteBindings: false,
            persistState: { path: ".wrangler/dx-state" },
            auxiliaryWorkers: [
              { configPath: "scripts/dev/config/ingest.jsonc", devOnly: true },
              {
                configPath: "scripts/dev/config/processor.jsonc",
                devOnly: true,
              },
              { configPath: "scripts/dev/config/public.jsonc", devOnly: true },
            ],
          }),
        ]),
  ],
}));
