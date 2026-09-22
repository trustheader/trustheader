/* global process */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const checkerScript = path.join(repositoryRoot, "scripts/ci/verify-isolated-configs.mjs");
const temporaryPaths = [];

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-isolation-"));
  temporaryPaths.push(directory);
  return directory;
}

function runChecker(staging, production) {
  try {
    return {
      output: execFileSync(
        process.execPath,
        [checkerScript, "--staging", staging, "--production", production],
        {
          cwd: repositoryRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      ),
      error: "",
      status: 0,
    };
  } catch (error) {
    return { output: error.stdout, error: error.stderr, status: error.status };
  }
}

function config(suffix) {
  return {
    env: {
      app: {
        name: `worker-${suffix}`,
        d1_databases: [{ database_id: `d1-${suffix}`, database_name: `database-${suffix}` }],
        r2_buckets: [{ bucket_name: `bucket-${suffix}` }],
        queues: {
          producers: [{ queue: `queue-${suffix}` }],
          consumers: [{ queue: `queue-${suffix}` }],
        },
        kv_namespaces: [{ id: `kv-${suffix}` }],
        durable_objects: { bindings: [{ class_name: "State" }] },
        workflows: [{ name: `workflow-${suffix}` }],
        analytics_engine_datasets: [{ dataset: `analytics-${suffix}` }],
        ratelimits: [{ namespace_id: `rate-${suffix}` }],
        secrets_store_secrets: [{ store_id: `store-${suffix}` }],
        routes: [{ custom_domain: true, pattern: `host-${suffix}.example.test` }],
        services: [{ service: `service-${suffix}` }],
        vars: { REPORTING_DOMAIN: `reports-${suffix}.example.test` },
      },
    },
  };
}

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0))
    rmSync(temporaryPath, { force: true, recursive: true });
});

describe("resolved stack isolation", () => {
  it("fails without disclosing the shared production identifier", () => {
    const directory = temporaryDirectory();
    const stagingPath = path.join(directory, "staging.json");
    const productionPath = path.join(directory, "production.json");
    const production = config("production");
    production.env.app.name = "worker-staging";
    writeFileSync(stagingPath, JSON.stringify(config("staging")));
    writeFileSync(productionPath, JSON.stringify(production));

    const result = runChecker(stagingPath, productionPath);

    expect(result.status).toBe(1);
    expect(result.error).toContain("share a workerName");
    expect(result.error).not.toContain("worker-staging");
  });

  it("accepts two resolved configurations with no shared resources", () => {
    const directory = temporaryDirectory();
    const stagingPath = path.join(directory, "staging.json");
    const productionPath = path.join(directory, "production.json");
    writeFileSync(stagingPath, JSON.stringify(config("staging")));
    writeFileSync(productionPath, JSON.stringify(config("production")));

    expect(runChecker(stagingPath, productionPath)).toMatchObject({
      error: "",
      output: "resolved stack isolation verified\n",
      status: 0,
    });
  });
});
