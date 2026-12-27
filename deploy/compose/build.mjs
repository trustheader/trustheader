// Image build step: bundle the Workers and record what the runtime configuration needs from
// wrangler.jsonc and migrations/.
import { copyFile, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parseJsonc } from "../../scripts/shared/jsonc.mjs";
import { SERVICES } from "./config.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Copies the workerd binary pinned directly in package.json (independent of miniflare). */
export async function copyPinnedWorkerd(destination, projectRoot = root) {
  const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  const expected = pkg.devDependencies?.workerd;
  if (typeof expected !== "string" || !/^\d+\.\d+\.\d+$/u.test(expected)) {
    throw new Error(
      `package.json must pin an exact devDependencies.workerd version, got ${expected}`,
    );
  }
  const fromRoot = createRequire(path.join(projectRoot, "package.json"));
  const installed = fromRoot("workerd/package.json");
  if (installed.version !== expected) {
    throw new Error(
      `workerd version mismatch: installed ${installed.version} !== pinned ${expected}`,
    );
  }
  const binary = fromRoot("workerd").default;
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(binary, destination);
}

export async function readManifest() {
  const wrangler = parseJsonc(await readFile(path.join(root, "wrangler.jsonc"), "utf8"));
  const services = Object.fromEntries(
    SERVICES.map((name) => {
      const env = wrangler.env[name];
      return [
        name,
        {
          vars: env.vars ?? {},
          r2Buckets: (env.r2_buckets ?? []).map((b) => ({
            binding: b.binding,
            bucket: b.bucket_name,
          })),
          queueProducers: env.queues?.producers ?? [],
          rateLimits: (env.ratelimits ?? []).map((r) => ({
            name: r.name,
            namespace: r.namespace_id,
            simple: r.simple,
          })),
        },
      ];
    }),
  );
  const { assets, queues, triggers } = {
    ...wrangler.env.processor,
    assets: wrangler.env.app.assets,
  };
  const { directory: _directory, binding: _binding, ...assetsConfig } = assets;
  return {
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags ?? [],
    services,
    consumers: queues.consumers.map((c) => ({
      queue: c.queue,
      maxRetries: c.max_retries,
      retryDelay: c.retry_delay,
      ...(c.dead_letter_queue ? { deadLetterQueue: c.dead_letter_queue } : {}),
    })),
    crons: triggers.crons,
    assets: { config: assetsConfig },
  };
}

async function main(output, workerdOutput) {
  await mkdir(output, { recursive: true });
  const entries = {
    ingest: "src/selfhost/ingest.ts",
    processor: "src/selfhost/processor.ts",
    app: "src/selfhost/app.ts",
    public: "src/selfhost/public.ts",
    migrate: "src/selfhost/migrate.ts",
    "analytics-sink": "src/selfhost/analytics-sink.ts",
  };
  await build({
    absWorkingDir: root,
    entryPoints: entries,
    outdir: path.resolve(output),
    bundle: true,
    format: "esm",
    target: "es2024",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
  });
  const directory = path.join(root, "migrations");
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const migrations = await Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(path.join(directory, name), "utf8") })),
  );
  await writeFile(path.join(output, "migrations.json"), JSON.stringify(migrations));
  await writeFile(path.join(output, "manifest.json"), JSON.stringify(await readManifest()));
  await cp(path.join(root, "dist", "client"), path.join(output, "client"), { recursive: true });
  if (workerdOutput) {
    await copyPinnedWorkerd(path.resolve(workerdOutput));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv[2] ?? path.join(root, "dist", "compose"), process.argv[3]);
}
