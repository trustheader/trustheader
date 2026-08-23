/* global process */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const policyCheck = path.join(repositoryRoot, "scripts/policy/check.mjs");
const temporaryRoots = [];

function createFixture(options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-policy-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "src/shared"), { recursive: true });
  mkdirSync(path.join(root, "migrations"), { recursive: true });
  writeFileSync(
    path.join(root, "src/shared/resolver.ts"),
    options.resolverSource ?? "export {};\n",
  );
  writeFileSync(path.join(root, "src/example.ts"), options.source ?? "export {};\n");
  mkdirSync(path.join(root, "docs/data-sources"), { recursive: true });
  const reviewedSource = options.source ?? "export {};\n";
  const metadata = {
    status: "active",
    sourceUrls: ["https://example.invalid/data"],
    checkedAt: "2026-08-20",
    licence: { spdx: "CC0-1.0", evidenceUrl: "https://example.invalid/licence" },
    acquisitionMode: "source-embedded",
    redistribution: { verdict: "permitted", evidence: "Fixture grant." },
    consumers: ["src/example.ts"],
  };
  writeFileSync(
    path.join(root, "docs/data-sources/inventory.json"),
    JSON.stringify({
      schemaVersion: 1,
      excludedScopes: ["e2e", "report-inbox", "test"],
      entries: [
        {
          id: "fixture-data",
          name: "Fixture data",
          ...metadata,
          reviewedMetadataSha256: createHash("sha256")
            .update(JSON.stringify(metadata))
            .digest("hex"),
          reviewedInputs: [
            {
              path: "src/example.ts",
              sha256: createHash("sha256").update(reviewedSource).digest("hex"),
            },
          ],
        },
      ],
    }),
  );
  mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    path.join(root, ".github/workflows/ci.yml"),
    `jobs:\n  gate:\n    runs-on: ${options.runnerLabel ?? "arc-arm64"}\n`,
  );
  writeFileSync(
    path.join(root, "migrations/0001_initial.sql"),
    options.migration ??
      "CREATE TABLE example (tenant_id TEXT NOT NULL, id INTEGER PRIMARY KEY);\n",
  );

  const signal = (destination) => ({
    enabled: true,
    destinations: [destination],
    head_sampling_rate: 1,
    persist: false,
  });
  const worker =
    options.observability === false
      ? {}
      : {
          observability: {
            logs: signal("grafana-logs"),
            traces: signal("grafana-traces"),
          },
        };
  const app = {
    ...worker,
    assets: {
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: options.appWorkerFirst !== false,
    },
  };
  writeFileSync(
    path.join(root, "wrangler.jsonc"),
    JSON.stringify({
      env: { ingest: worker, processor: worker, report_auth_dns: worker, app, public: worker },
    }),
  );
  return root;
}

function runPolicy(root) {
  try {
    return execFileSync(process.execPath, [policyCheck, root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return error.stderr;
  }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("Workers policy check", () => {
  it("accepts the required signal shape and tenant-scoped migration", () => {
    expect(runPolicy(createFixture())).toContain("Workers policy check passed.");
  });

  it("fails rather than skipping missing observability input", () => {
    expect(runPolicy(createFixture({ observability: false }))).toContain(
      "Design rule 11: ingest observability.logs.enabled must be explicitly true.",
    );
  });

  it("rejects a workflow job on a GitHub-hosted runner", () => {
    expect(runPolicy(createFixture({ runnerLabel: "ubuntu-latest" }))).toContain(
      "runs-on must be a self-hosted label (arc-arm64), not ubuntu-latest.",
    );
  });

  it("requires all application assets to traverse Worker authentication", () => {
    expect(runPolicy(createFixture({ appWorkerFirst: false }))).toContain(
      "app assets must set run_worker_first to true",
    );
  });

  it("flags unbounded mapped I/O and resolver URLs assigned before fetch", () => {
    const output = runPolicy(
      createFixture({
        source: `
        const names = ['a'];
        await Promise.all(names.map((name) => fetch(name)));
        const resolverUrl = env.DNS_RESOLVER_PRIMARY;
        await fetch(resolverUrl);
      `,
      }),
    );
    expect(output).toContain(
      "Design rule 3: src/example.ts uses Promise.all() over a mapped collection.",
    );
    expect(output).toContain("fetches a DNS resolver outside src/shared/resolver.ts");
  });

  it("allows resolver URLs assigned before fetch inside the resolver module", () => {
    expect(
      runPolicy(
        createFixture({
          resolverSource: `
            const resolverUrl = env.DNS_RESOLVER_PRIMARY;
            await fetch(resolverUrl);
          `,
        }),
      ),
    ).toContain("Workers policy check passed.");
  });

  it.each([
    'await fetch(new URL("/dns-query", env.DNS_RESOLVER_PRIMARY));',
    "await fetch(`${env.DNS_RESOLVER_PRIMARY}/dns-query`);",
    'await fetch(env.DNS_RESOLVER_PRIMARY + "/dns-query");',
  ])("flags a constructed resolver URL outside the resolver module", (source) => {
    expect(runPolicy(createFixture({ source }))).toContain(
      "fetches a DNS resolver outside src/shared/resolver.ts",
    );
  });

  it("flags a migration table that omits tenant_id", () => {
    expect(
      runPolicy(
        createFixture({
          migration: "CREATE TABLE example (id INTEGER PRIMARY KEY);\n",
        }),
      ),
    ).toContain(
      "Domain contract §2.2: migrations/0001_initial.sql table example omits tenant_id TEXT NOT NULL.",
    );
  });

  it("permits only the named pre-resolution lifecycle table without tenant ownership", () => {
    const output = runPolicy(
      createFixture({
        migration: `CREATE TABLE pre_resolution_ingest_archive (
          r2_key TEXT PRIMARY KEY,
          received_at TEXT NOT NULL,
          resolution_outcome TEXT NOT NULL CHECK (
            resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous')
          ),
          first_observed_at TEXT NOT NULL,
          raw_deleted_at TEXT
        );`,
      }),
    );

    expect(output).not.toContain("pre_resolution_ingest_archive omits tenant_id");
  });

  it("rejects a malformed copy of the named global lifecycle exception", () => {
    expect(
      runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_ingest_archive (
            r2_key TEXT,
            received_at TEXT NOT NULL
          );`,
        }),
      ),
    ).toContain("Domain contract §2.2.1");
  });

  it("rejects extra columns on the exact global lifecycle exception", () => {
    expect(
      runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_ingest_archive (
            r2_key TEXT PRIMARY KEY,
            received_at TEXT NOT NULL,
            resolution_outcome TEXT NOT NULL CHECK (
              resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous')
            ),
            first_observed_at TEXT NOT NULL,
            raw_deleted_at TEXT,
            payload TEXT
          );`,
        }),
      ),
    ).toContain("Domain contract §2.2.1");
  });

  it("rejects an expanded outcome set on the exact global lifecycle exception", () => {
    expect(
      runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_ingest_archive (
            r2_key TEXT PRIMARY KEY,
            received_at TEXT NOT NULL,
            resolution_outcome TEXT NOT NULL CHECK (
              resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous', 'tenant-owned')
            ),
            first_observed_at TEXT NOT NULL,
            raw_deleted_at TEXT
          );`,
        }),
      ),
    ).toContain("Domain contract §2.2.1");
  });

  it("rejects later columns added to the exact global lifecycle exception", () => {
    expect(
      runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_ingest_archive (
            r2_key TEXT PRIMARY KEY,
            received_at TEXT NOT NULL,
            resolution_outcome TEXT NOT NULL CHECK (
              resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous')
            ),
            first_observed_at TEXT NOT NULL,
            raw_deleted_at TEXT
          );
          ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;`,
        }),
      ),
    ).toContain("alters the exact global pre-resolution lifecycle shape");
  });

  it("ignores transient migration tables without relaxing application-table scoping", () => {
    const output = runPolicy(
      createFixture({
        migration: `
          CREATE TABLE migration_0016_count_guard (
            difference INTEGER NOT NULL CHECK (difference = 0)
          );
          CREATE TABLE example (id INTEGER PRIMARY KEY);
        `,
      }),
    );

    expect(output).not.toContain("table migration_0016_count_guard omits");
    expect(output).toContain(
      "Domain contract §2.2: migrations/0001_initial.sql table example omits tenant_id TEXT NOT NULL.",
    );
  });
});
