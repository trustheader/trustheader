/* global URL */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const configRoot = join(repositoryRoot, "scripts", "dev", "config");
const workerNames = ["app", "ingest", "processor", "public"];

function readJsonc(worker) {
  const source = readFileSync(join(configRoot, `${worker}.jsonc`), "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(source);
}

describe("local Worker configuration", () => {
  it("declares common local resources plus processor-only reference data", () => {
    const configs = workerNames.map(readJsonc);

    for (const [index, config] of configs.entries()) {
      if (workerNames[index] === "app") {
        expect(config.main).toBe("../local-app.ts");
      } else if (workerNames[index] === "processor") {
        expect(config.main).toBe("../local-processor.ts");
      } else {
        expect(config.main).toMatch(/^\.\.\/\.\.\/\.\.\/src\/workers\//);
      }
      expect(config.d1_databases).toEqual([
        expect.objectContaining({
          binding: "DB",
          database_name: "dmarc-reporties-local",
        }),
      ]);
      expect(config.r2_buckets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            binding: "ARCHIVE",
            bucket_name: "dmarc-reporties-archive-local",
          }),
        ]),
      );
      expect(config.kv_namespaces).toEqual([
        expect.objectContaining({
          binding: "CACHE",
          id: "local-cache-namespace",
        }),
      ]);
      expect(config.queues.producers).toEqual([
        expect.objectContaining({
          binding: "INGEST_QUEUE",
          queue: "dmarc-reporties-ingest-local",
        }),
      ]);
      expect(JSON.stringify(config)).not.toMatch(/"remote"\s*:\s*true/);
      expect(JSON.stringify(config)).not.toMatch(/account_id|zone_id|database_id/i);
    }

    expect(configs.map((config) => config.compatibility_date)).toEqual([
      "2026-08-17",
      "2026-08-17",
      "2026-08-17",
      "2026-08-17",
    ]);
    expect(configs[0].assets).toMatchObject({
      directory: "../../../dist/client",
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: true,
    });
    expect(configs[2].r2_buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binding: "REFERENCE_DATA",
          bucket_name: "dmarc-reporties-reference-data-local",
        }),
      ]),
    );
    expect(configs[2].triggers.crons).toEqual(["0 12 * * *"]);
    // The ingest handler refuses every message without a positive recipient limit.
    expect(Number(configs[1].vars.INGEST_RECIPIENT_WINDOW_LIMIT)).toBeGreaterThan(0);
    expect(configs[1].ratelimits).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "INGEST_RATE_LIMITER" })]),
    );
    expect(configs[3].ratelimits).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "TLSRPT_RATE_LIMITER" })]),
    );
    expect(configs[3].vars.MAX_RAW_REPORT_BYTES).toBe("26214400");
    expect(configs[3].r2_buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binding: "HOSTED_ASSETS",
          bucket_name: "dmarc-reporties-hosted-assets-local",
        }),
      ]),
    );
    for (const config of [configs[0], configs[1]]) {
      expect(config.r2_buckets).toHaveLength(1);
    }
  });
});
