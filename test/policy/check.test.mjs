/* global process */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  PROGRAMMATIC_ONLY_ROUTES,
  validateApiRouteAccounting,
} from "../../scripts/policy/api-route-accounting.mjs";
import { validateUnusedBindings } from "../../scripts/policy/unused-bindings.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const policyCheck = path.join(repositoryRoot, "scripts/policy/check.mjs");
const temporaryRoots = [];

function createFixture(options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-policy-"));
  temporaryRoots.push(root);
  mkdirSync(path.join(root, "src/shared"), { recursive: true });
  mkdirSync(path.join(root, "src/api"), { recursive: true });
  mkdirSync(path.join(root, "src/client"), { recursive: true });
  mkdirSync(path.join(root, "src/observability"), { recursive: true });
  mkdirSync(path.join(root, "migrations"), { recursive: true });
  writeFileSync(
    path.join(root, "src/shared/resolver.ts"),
    options.resolverSource ?? "export {};\n",
  );
  writeFileSync(path.join(root, "src/example.ts"), options.source ?? "export {};\n");
  writeFileSync(
    path.join(root, "src/observability/alerts.ts"),
    `export const NO_REPORT_ALERT_TEMPLATE = { uid: "dmarc-ingest-no-report" };
     export const STATIC_ALERT = { uid: "dmarc-ingest-fixture" };\n`,
  );
  writeFileSync(
    path.join(root, "src/observability/telemetry.ts"),
    "const SUBJECT_KEY_PATTERN = /^[0-9a-f]{16}$/u;\n",
  );
  const routeSource =
    options.routeSource ??
    `export const API_V1_ROUTES = [
        { method: "GET", path: "/api/v1/example" },
        { method: "POST", path: "/api/v1/alerts/template-trigger" },
        { method: "POST", path: "/api/v1/pending-changes/detect" },
      ] as const;\n`;
  const registrySeams = PROGRAMMATIC_ONLY_ROUTES.filter(
    ({ path: routePath }) =>
      routePath !== "/api/v1/alerts/template-trigger" &&
      routePath !== "/api/v1/pending-changes/detect",
  )
    .map(
      ({ method, path: routePath }) =>
        `        { method: ${JSON.stringify(method)}, path: ${JSON.stringify(routePath)} },`,
    )
    .join("\n");
  writeFileSync(
    path.join(root, "src/api/routes.ts"),
    routeSource.replace(
      "export const API_V1_ROUTES = [",
      `export const API_V1_ROUTES = [\n${registrySeams}`,
    ),
  );
  writeFileSync(
    path.join(root, "src/client/example.jsx"),
    options.clientSource ??
      `export async function load(request) { return request("/api/v1/example"); }\n`,
  );
  const additionalImports = (options.additionalSources ?? []).map((source, index) => {
    const name = `policy-case-${index}.ts`;
    writeFileSync(path.join(root, "src", name), source);
    return `import "./${name}";`;
  });
  writeFileSync(
    path.join(root, "src/fixture-entry.ts"),
    `import "./example";
import "./shared/resolver";
import "./api/routes";
import "./client/example.jsx";
import "./observability/alerts";
import "./observability/telemetry";
${additionalImports.join("\n")}
`,
  );
  writeFileSync(
    path.join(root, "src/client/main.jsx"),
    options.entrySource ?? `import "./example.jsx";\n`,
  );
  mkdirSync(path.join(root, "docs/data-sources"), { recursive: true });
  const reviewedSource = options.source ?? "export {};\n";
  const metadata = {
    status: "active",
    sourceUrls: ["https://example.invalid/data"],
    checkedAt: "2026-08-20",
    licence: {
      spdx: "CC0-1.0",
      evidenceUrl: "https://example.invalid/licence",
    },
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
    `jobs:
  gate:
    runs-on: ${options.runnerLabel ?? "ubuntu-latest"}
  deploy:
    environment: production
    steps:
      - run: npx wrangler deploy --dry-run --cwd "$RUNNER_TEMP" --config "$RUNNER_TEMP/wrangler.resolved.json" --env app
`,
  );
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      scripts: {
        "deploy:dry-run":
          'wrangler deploy --dry-run --cwd /tmp --config "$repo_root/wrangler.jsonc" --env app',
      },
    }),
  );
  writeFileSync(
    path.join(root, "migrations/0001_initial.sql"),
    options.migration ??
      "CREATE TABLE example (tenant_id TEXT NOT NULL, id INTEGER PRIMARY KEY);\n",
  );

  const signal = (destination, enabled = true) => ({
    enabled,
    destinations: [destination],
    head_sampling_rate: 1,
    persist: false,
  });
  const worker =
    options.observability === false
      ? { main: "src/fixture-entry.ts" }
      : {
          main: "src/fixture-entry.ts",
          observability: {
            logs: signal("grafana-logs"),
            traces: signal("grafana-traces", false),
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
      env: {
        ingest: { ...worker, workers_dev: false },
        processor: { ...worker, workers_dev: false },
        report_auth_dns: { ...worker, workers_dev: false },
        app: { ...app, workers_dev: false },
        mcp: { ...worker, workers_dev: true },
        public: { ...worker, workers_dev: false },
      },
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
    expect(runPolicy(createFixture())).not.toContain("API route accounting:");
  });

  it("allows exactly the MCP Worker on workers.dev", () => {
    expect(runPolicy(createFixture())).not.toContain("workers.dev exposure:");
  });

  it.each([
    ["public", true, false],
    ["new_worker", true, false],
    ["new_worker", undefined, false],
    ["mcp", false, true],
  ])("rejects %s with workers_dev=%s", (workerName, value, required) => {
    const root = createFixture();
    const configPath = path.join(root, "wrangler.jsonc");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.env[workerName] = {
      ...(config.env[workerName] ?? config.env.public),
      workers_dev: value,
    };
    writeFileSync(configPath, JSON.stringify(config));

    expect(runPolicy(root)).toContain(
      `workers.dev exposure: ${workerName} must set workers_dev to ${required}.`,
    );
  });

  it("rejects top-level workers_dev exposure", () => {
    const root = createFixture();
    const configPath = path.join(root, "wrangler.jsonc");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(configPath, JSON.stringify({ ...config, workers_dev: true }));

    expect(runPolicy(root)).toContain(
      "workers.dev exposure: top-level Worker must set workers_dev to false.",
    );
  });

  it("rejects a newly canonical route without a client caller", async () => {
    const root = createFixture({
      routeSource: `export const API_V1_ROUTES = [
        { method: "GET", path: "/api/v1/example" },
        { method: "GET", path: "/api/v1/newly-uncalled" },
        { method: "POST", path: "/api/v1/alerts/template-trigger" },
        { method: "POST", path: "/api/v1/pending-changes/detect" },
      ] as const;\n`,
    });

    await expect(validateApiRouteAccounting(root)).resolves.toMatchObject({
      failures: [
        "API route accounting: no shipping client caller or programmatic-only reason: GET /api/v1/newly-uncalled.",
      ],
    });
  });

  it("rejects a Wrangler binding that shipping source never reads", async () => {
    const root = createFixture();
    const config = JSON.parse(await readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));
    config.env.app.ratelimits = [
      {
        name: "UNUSED_FIXTURE_LIMITER",
        namespace_id: "1000",
        simple: { limit: 1, period: 60 },
      },
    ];

    await expect(validateUnusedBindings(root, config)).resolves.toContain(
      "Unused binding declaration: app binding UNUSED_FIXTURE_LIMITER is never read under src/.",
    );
  });

  it("reports a missing source tree through the policy failure aggregator", () => {
    const root = createFixture();
    rmSync(path.join(root, "src"), { recursive: true });

    expect(runPolicy(root)).toContain("Unused bindings: required input is missing: src/");
  });

  it("rejects token reasons and stale exact-path binding exceptions", async () => {
    const root = createFixture();
    const config = JSON.parse(await readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));

    await expect(
      validateUnusedBindings(root, config, [
        { environment: "app", name: "REMOVED_BINDING", reason: "legacy" },
      ]),
    ).resolves.toEqual(
      expect.arrayContaining([
        "Unused binding declaration: exception needs a substantive reason: app:REMOVED_BINDING.",
        "Unused binding declaration: exception is stale: app:REMOVED_BINDING.",
      ]),
    );
  });

  it("rejects a programmatic-only route that is no longer canonical", async () => {
    const root = createFixture();
    const stale = [
      ...PROGRAMMATIC_ONLY_ROUTES,
      {
        method: "GET",
        path: "/api/v1/removed",
        reason: "No longer a real endpoint.",
      },
    ];

    await expect(validateApiRouteAccounting(root, stale)).resolves.toMatchObject({
      failures: ["API route accounting: programmatic-only entry is stale: GET /api/v1/removed."],
    });
  });

  it("rejects a programmatic-only entry with a blank reason", async () => {
    const root = createFixture();
    await expect(
      validateApiRouteAccounting(root, [
        {
          method: "POST",
          path: "/api/v1/alerts/template-trigger",
          reason: "   ",
        },
      ]),
    ).resolves.toMatchObject({
      failures: expect.arrayContaining([
        "API route accounting: programmatic-only entry needs a non-empty reason: POST /api/v1/alerts/template-trigger.",
      ]),
    });
  });

  it("rejects a programmatic-only entry with a token reason", async () => {
    const root = createFixture();
    await expect(
      validateApiRouteAccounting(root, [
        {
          method: "POST",
          path: "/api/v1/alerts/template-trigger",
          reason: "harness",
        },
      ]),
    ).resolves.toMatchObject({
      failures: expect.arrayContaining([
        "API route accounting: programmatic-only entry needs a substantive reason: POST /api/v1/alerts/template-trigger.",
      ]),
    });
  });

  it("matches parameterized caller construction but not an unrelated route literal", async () => {
    const root = createFixture({
      routeSource: `export const API_V1_ROUTES = [
        { method: "GET", path: "/api/v1/reports/:reportId" },
        { method: "POST", path: "/api/v1/alerts/template-trigger" },
        { method: "POST", path: "/api/v1/pending-changes/detect" },
        { method: "GET", path: "/api/v1/uncalled" },
      ] as const;\n`,
      clientSource: `
        const unrelated = "/api/v1/uncalled";
        console.info(unrelated);
        export async function load(reportId, request) {
          return request(\`/api/v1/reports/\${encodeURIComponent(reportId)}\`);
        }
      `,
    });
    const result = await validateApiRouteAccounting(root);

    expect(result.inventory).toContainEqual(
      expect.objectContaining({
        method: "GET",
        path: "/api/v1/reports/:reportId",
        status: "reached",
      }),
    );
    expect(result.failures).toContain(
      "API route accounting: no shipping client caller or programmatic-only reason: GET /api/v1/uncalled.",
    );
  });

  it("does not count an unimported client caller as a reached route", async () => {
    const root = createFixture({
      routeSource: `export const API_V1_ROUTES = [
        { method: "GET", path: "/api/v1/example" },
        { method: "GET", path: "/api/v1/export" },
        { method: "POST", path: "/api/v1/alerts/template-trigger" },
        { method: "POST", path: "/api/v1/pending-changes/detect" },
      ] as const;\n`,
    });
    writeFileSync(
      path.join(root, "src/client/orphan-export.jsx"),
      `import { exportData } from "./orphan-export-helper.jsx";
       void exportData();\n`,
    );
    writeFileSync(
      path.join(root, "src/client/orphan-export-helper.jsx"),
      `export async function exportData(request) { return request("/api/v1/export"); }\n`,
    );

    const result = await validateApiRouteAccounting(root);
    expect(result.inventory).toContainEqual(
      expect.objectContaining({
        method: "GET",
        path: "/api/v1/export",
        status: "currently-unreachable",
      }),
    );
    expect(result.failures).toContain(
      "API route accounting: no shipping client caller or programmatic-only reason: GET /api/v1/export.",
    );
  });

  it("counts a caller reachable through a mounted dynamic import", async () => {
    const root = createFixture({
      entrySource: `void import("./example.jsx");\n`,
    });
    await expect(validateApiRouteAccounting(root)).resolves.toMatchObject({
      failures: [],
    });
  });

  it("fails rather than skipping missing observability input", () => {
    expect(runPolicy(createFixture({ observability: false }))).toContain(
      "Design rule 11: ingest observability.logs.enabled must be explicitly true.",
    );
  });

  it.each([
    ["self-hosted", "self-hosted"],
    ["private-fleet-x64", "private-fleet-x64"],
    ["[self-hosted, linux]", "[self-hosted, linux]"],
    ["${{ inputs.runner }}", "${{ inputs.runner }}"],
    ["\n      group: private", "a nested value"],
    ["'self-hosted' # ubuntu-latest", "self-hosted"],
  ])("rejects a workflow job on runner %j", (runnerLabel, reported) => {
    expect(runPolicy(createFixture({ runnerLabel }))).toContain(
      `runs-on must be a GitHub-hosted label (ubuntu-latest, ubuntu-24.04, ubuntu-24.04-arm), not ${reported}.`,
    );
  });

  it("accepts the GitHub-hosted labels", () => {
    for (const runnerLabel of ["ubuntu-latest", '"ubuntu-24.04"', "ubuntu-24.04-arm # arm64"]) {
      expect(runPolicy(createFixture({ runnerLabel }))).not.toContain("runs-on must be");
    }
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

  it.each([
    "export function lookup(fetcher = fetch) { return fetcher; }\n",
    "export const context = { fetcher: fetch };\n",
    "export const context = { fetcher: (fetch) };\n",
    "export const context = { fetcher: fetch as typeof fetch };\n",
    "export const context = { fetcher: <typeof fetch>fetch };\n",
    "export const context = { fetcher: fetch! };\n",
  ])("rejects a stored raw global fetch reference", (source) => {
    expect(runPolicy(createFixture({ source }))).toContain(
      "Design rule 14: src/example.ts stores the bare global fetch.",
    );
  });

  it.each([
    "export async function handle(request) { return request.json(); }\n",
    "export async function handle(request) { return (request as Request).json(); }\n",
    "export async function handle(request) { return request?.text(); }\n",
    "export async function handle(req) { return req.clone().arrayBuffer(); }\n",
    "export async function handle(incoming) { return new Response(incoming.body).json(); }\n",
  ])("rejects an API route that reads a body without a limit: %s", (source) => {
    const root = createFixture();
    mkdirSync(path.join(root, "src/api/modules"), { recursive: true });
    writeFileSync(path.join(root, "src/api/modules/new-route.ts"), source);

    expect(runPolicy(root)).toContain(
      "Request body policy: src/api/modules/new-route.ts reads a whole body with no size limit.",
    );
  });

  it("allows a bounded request read and an upstream response in an API route", () => {
    const root = createFixture();
    writeFileSync(
      path.join(root, "src/api/new-route.ts"),
      `import { readJsonBody } from "./request-body";
       export async function handle(request) {
         const body = await readJsonBody(request, 1_024);
         const response = await lookup(body);
         return Response.json(await response.json());
       }\n`,
    );
    // The same call is outside this rule when the file is not an API route.
    writeFileSync(
      path.join(root, "src/shared/reader.ts"),
      "export async function read(request) { return request.json(); }\n",
    );

    expect(runPolicy(root)).not.toContain("Request body policy:");
  });

  it("allows a shorthand property for a locally bound fetch", () => {
    const output = runPolicy(
      createFixture({
        additionalSources: [
          "export function lookup(fetch) { return { fetch }; }\n",
          "export function lookup({ fetch }) { return { fetch }; }\n",
          "export function lookup() { const fetch = () => null; return { fetch }; }\n",
          "export function lookup() { const { fetch } = provider; return { fetch }; }\n",
          "import { fetch } from './fetcher'; export const context = { fetch };\n",
        ],
      }),
    );
    expect(output).not.toContain("stores the bare global fetch.");
  });

  it("allows stored references to a locally bound fetch", () => {
    const output = runPolicy(
      createFixture({
        additionalSources: [
          "export function lookup(fetch) { const fetcher = fetch; return fetcher; }\n",
          "export function lookup({ fetch }) { return { fetcher: fetch }; }\n",
          "export function lookup() { const { fetch } = provider; return fetch as typeof fetch; }\n",
        ],
      }),
    );
    expect(output).not.toContain("stores the bare global fetch.");
  });

  it("rejects a shorthand property for global fetch", () => {
    expect(runPolicy(createFixture({ source: "export const context = { fetch };\n" }))).toContain(
      "Design rule 14: src/example.ts stores the bare global fetch.",
    );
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
    ).not.toContain("API route accounting:");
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

  it("accepts a tenant primary key whose not-null constraint is enforced by WITHOUT ROWID", () => {
    expect(
      runPolicy(
        createFixture({
          migration: "CREATE TABLE example (tenant_id TEXT PRIMARY KEY) WITHOUT ROWID;\n",
        }),
      ),
    ).not.toContain("table example omits tenant_id TEXT NOT NULL");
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
        ) WITHOUT ROWID;`,
      }),
    );

    expect(output).not.toContain("pre_resolution_ingest_archive omits tenant_id");
  });

  it.each(["'processing', 'retention'", "'processing', 'retention', 'replay'"])(
    "permits the exact reference-bound pre-resolution lease kinds %s",
    (kinds) => {
      const output = runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_processing_lease (
          r2_key TEXT PRIMARY KEY,
          claim_token TEXT NOT NULL,
          claim_kind TEXT NOT NULL,
          claimed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          FOREIGN KEY (r2_key) REFERENCES pre_resolution_ingest_archive (r2_key) ON DELETE CASCADE,
          CHECK (length(claim_token) BETWEEN 1 AND 128),
          CHECK (claim_kind IN (${kinds})),
          CHECK (claimed_at >= 0),
          CHECK (expires_at > claimed_at)
        ) WITHOUT ROWID;`,
        }),
      );

      expect(output).not.toContain("pre_resolution_processing_lease omits tenant_id");
      expect(output).not.toContain("table pre_resolution_processing_lease does not match");
    },
  );

  it("rejects an unreferenced copy of the global pre-resolution lease exception", () => {
    expect(
      runPolicy(
        createFixture({
          migration: `CREATE TABLE pre_resolution_processing_lease (
            r2_key TEXT PRIMARY KEY,
            claim_token TEXT NOT NULL,
            claim_kind TEXT NOT NULL,
            claimed_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );`,
        }),
      ),
    ).toContain("table pre_resolution_processing_lease does not match");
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

  it("permits the closed lifetime replay budget addition", () => {
    const migration = readFileSync(
      path.join(repositoryRoot, "migrations/0090_pre_resolution_replay_attempts.sql"),
      "utf8",
    );
    expect(runPolicy(createFixture({ migration }))).not.toContain("Domain contract §2.2.1");
  });

  it.each([
    "payload TEXT",
    "tenant_id TEXT NOT NULL",
    "replay_attempts TEXT NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8)",
    "replay_attempts INTEGER DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8)",
    "replay_attempts INTEGER NOT NULL DEFAULT 1 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8)",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (replay_attempts BETWEEN 0 AND 8)",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'INTEGER' AND replay_attempts BETWEEN 0 AND 8)",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN -1 AND 8)",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 9)",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8), payload TEXT",
    "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8); ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT",
  ])("rejects unauthorized lifecycle additions: %s", (definition) => {
    expect(
      runPolicy(
        createFixture({
          migration: `ALTER TABLE pre_resolution_ingest_archive ADD COLUMN ${definition};`,
        }),
      ),
    ).toContain("alters the exact global pre-resolution lifecycle shape");
  });

  describe("SQLite-valid lifecycle ALTER lexical controls at the policy CLI", () => {
    const lifecycleFinding = "alters the exact global pre-resolution lifecycle shape";
    const baselineSchema = `CREATE TABLE pre_resolution_ingest_archive (
      r2_key TEXT PRIMARY KEY,
      received_at TEXT NOT NULL,
      resolution_outcome TEXT NOT NULL CHECK (
        resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous')
      ),
      first_observed_at TEXT NOT NULL,
      raw_deleted_at TEXT
    );`;
    let unrelatedFailures;
    const failureLines = (output, root) =>
      output
        .replaceAll(root, "<fixture>")
        .split("\n")
        .filter((line) => line.startsWith("- "));

    beforeAll(() => {
      const root = createFixture();
      unrelatedFailures = failureLines(runPolicy(root), root);
      expect(unrelatedFailures.join("\n")).not.toContain(lifecycleFinding);
    });

    function exercise(migration) {
      // Execute only these authored test cases, never migrations in the policy implementation.
      const sqlite = new DatabaseSync(":memory:");
      try {
        sqlite.exec(baselineSchema);
        sqlite.exec(migration);
        return sqlite;
      } catch (error) {
        sqlite.close();
        throw error;
      }
    }

    function expectCliFinding(migration, count) {
      const root = createFixture({ migration });
      const failures = failureLines(runPolicy(root), root);
      expect(failures.filter((line) => line.includes(lifecycleFinding))).toHaveLength(count);
      // Fixture policy failures are not evidence of detecting this ALTER.
      expect(failures.filter((line) => !line.includes(lifecycleFinding))).toEqual(
        unrelatedFailures,
      );
    }

    const targets = [
      "pre_resolution_ingest_archive",
      "'pre_resolution_ingest_archive'",
      '"pre_resolution_ingest_archive"',
      "`pre_resolution_ingest_archive`",
      "[pre_resolution_ingest_archive]",
      "main.pre_resolution_ingest_archive",
      "'main'.'pre_resolution_ingest_archive'",
      '"main"."pre_resolution_ingest_archive"',
      "`main`.`pre_resolution_ingest_archive`",
      "[main].[pre_resolution_ingest_archive]",
      "[main]/* schema separator */. -- target follows\n'pre_resolution_ingest_archive'",
    ];

    it.each(targets)("detects SQLite-valid unauthorized ADD target %s", (target) => {
      const migration = `ALTER TABLE ${target} ADD COLUMN payload TEXT;`;
      const sqlite = exercise(migration);
      try {
        expect(sqlite.prepare("PRAGMA table_info(pre_resolution_ingest_archive)").all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "payload" })]),
        );
      } finally {
        sqlite.close();
      }
      expectCliFinding(migration, 1);
    });

    it.each([
      "ALTER/* keyword separator */TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;",
      "ALTER-- keyword separator\nTABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;",
      "ALTER TABLE/* target separator */pre_resolution_ingest_archive ADD COLUMN payload TEXT;",
      "ALTER TABLE pre_resolution_ingest_archive/* action separator */ADD COLUMN payload TEXT;",
      "ALTER TABLE pre_resolution_ingest_archive-- action separator\nADD COLUMN payload TEXT;",
      "SELECT 'a; ALTER TABLE fake;'; /* ; */ ALTER/**/TABLE 'main'.'pre_resolution_ingest_archive' ADD/**/COLUMN payload TEXT;",
      "ALTER TABLE 'pre_resolution_ingest_archive' ADD COLUMN payload TEXT",
    ])("detects SQLite-valid comment/boundary variant %s", (migration) => {
      const sqlite = exercise(migration);
      try {
        expect(sqlite.prepare("PRAGMA table_info(pre_resolution_ingest_archive)").all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "payload" })]),
        );
      } finally {
        sqlite.close();
      }
      expectCliFinding(migration, 1);
    });

    it.each([
      "ALTER/**/TABLE 'main'.'pre_resolution_ingest_archive' DROP/**/COLUMN raw_deleted_at;",
      "ALTER TABLE [pre_resolution_ingest_archive] RENAME/**/COLUMN raw_deleted_at TO changed;",
      "ALTER TABLE `pre_resolution_ingest_archive`/**/RENAME TO other_archive;",
    ])("detects SQLite-valid destructive ALTER %s", (migration) => {
      const sqlite = exercise(migration);
      try {
        const columns = sqlite.prepare("PRAGMA table_info(pre_resolution_ingest_archive)").all();
        expect(columns.some(({ name }) => name === "raw_deleted_at")).toBe(false);
      } finally {
        sqlite.close();
      }
      expectCliFinding(migration, 1);
    });

    it.each([
      "-- ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;\nSELECT 1;",
      "/* ALTER TABLE pre_resolution_ingest_archive DROP COLUMN raw_deleted_at; */ SELECT 1;",
      "SELECT 'ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;';",
      "SELECT 'escaped '' quote; ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;';",
      'SELECT 1 AS "escaped "" quote; ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;";',
      "SELECT 1 AS `escaped `` quote; ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;`;",
      "SELECT 1 AS [; ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;];",
      "CREATE TABLE unrelated (value TEXT); ALTER TABLE unrelated ADD COLUMN note TEXT DEFAULT 'ALTER TABLE pre_resolution_ingest_archive ADD COLUMN payload TEXT;';",
    ])("does not mistake SQLite-valid comments/literals for ALTER %s", (migration) => {
      const sqlite = exercise(migration);
      sqlite.close();
      // The unrelated CREATE intentionally has its own tenant-scoping rejection.
      if (migration.startsWith("CREATE TABLE unrelated")) {
        expect(runPolicy(createFixture({ migration }))).not.toContain(lifecycleFinding);
      } else {
        expectCliFinding(migration, 0);
      }
    });

    it.each([
      "pre_resolution_ingest_archive_suffix",
      "pre_resolution_ingest_archive$other",
      "'main.pre_resolution_ingest_archive'",
      '"pre_resolution_ingest_archive""suffix"',
      "'pre_resolution_ingest_archive''suffix'",
      "`pre_resolution_ingest_archive``suffix`",
    ])("does not confuse a different SQLite table name with the lifecycle %s", (target) => {
      const sqlite = new DatabaseSync(":memory:");
      const migration = `ALTER TABLE ${target} ADD COLUMN payload TEXT;`;
      try {
        sqlite.exec(`CREATE TABLE ${target} (id INTEGER);`);
        sqlite.exec(migration);
      } finally {
        sqlite.close();
      }
      expectCliFinding(migration, 0);
    });

    it("permits only the closed addition with comments as token separators", () => {
      const migration = `ALTER/**/TABLE pre_resolution_ingest_archive
        ADD-- optional COLUMN\nCOLUMN replay_attempts INTEGER NOT NULL DEFAULT 0 /* ; */
        CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8);`;
      const sqlite = exercise(migration);
      try {
        sqlite.exec(`INSERT INTO pre_resolution_ingest_archive
          (r2_key, received_at, resolution_outcome, first_observed_at)
          VALUES ('fixture', 'now', 'unknown', 'now');`);
        expect(
          sqlite.prepare("SELECT replay_attempts FROM pre_resolution_ingest_archive").get(),
        ).toMatchObject({ replay_attempts: 0 });
        for (const value of ["-1", "9", "0.5", "NULL", "'text'"]) {
          expect(() =>
            sqlite.exec(`UPDATE pre_resolution_ingest_archive SET replay_attempts = ${value}`),
          ).toThrow();
        }
        sqlite.exec("UPDATE pre_resolution_ingest_archive SET replay_attempts = 8");
      } finally {
        sqlite.close();
      }
      expectCliFinding(migration, 0);
    });

    it("does not merge comments or quoted keywords into an authorized addition", () => {
      const definition =
        "replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8)";
      const variants = [
        ["split-type", definition.replace("INTEGER", "INT/**/EGER")],
        ["quoted-default", definition.replace("DEFAULT", '"DEFAULT"')],
        ["extra-check", `${definition} CHECK (replay_attempts < 8)`],
        ["extra-collation", `${definition} COLLATE NOCASE`],
        ["extra-column", `${definition}, payload TEXT`],
      ];
      const root = createFixture();
      const expectedFindings = variants.map(([name, altered], index) => {
        const filename = `migrations/000${index + 2}_${name}.sql`;
        writeFileSync(
          path.join(root, filename),
          `ALTER TABLE pre_resolution_ingest_archive ADD COLUMN ${altered};`,
        );
        return `- Domain contract §2.2.1: ${filename} ${lifecycleFinding}.`;
      });
      const failures = failureLines(runPolicy(root), root);
      expect(failures.filter((line) => line.includes(lifecycleFinding)).sort()).toEqual(
        expectedFindings.sort(),
      );
      expect(failures.filter((line) => !line.includes(lifecycleFinding))).toEqual(
        unrelatedFailures,
      );
    });

    it("keeps the authorized statement separate from a malicious second statement", () => {
      const authorized = readFileSync(
        path.join(repositoryRoot, "migrations/0090_pre_resolution_replay_attempts.sql"),
        "utf8",
      );
      const migration = `${authorized} /* ; */ ALTER/**/TABLE 'pre_resolution_ingest_archive' ADD COLUMN payload TEXT;`;
      const sqlite = exercise(migration);
      sqlite.close();
      expectCliFinding(migration, 1);
    });
  });

  it.each(["main.pre_resolution_ingest_archive", '"main"."pre_resolution_ingest_archive"'])(
    "rejects schema-qualified lifecycle additions: %s",
    (table) => {
      expect(
        runPolicy(createFixture({ migration: `ALTER TABLE ${table} ADD COLUMN payload TEXT;` })),
      ).toContain("alters the exact global pre-resolution lifecycle shape");
    },
  );

  it.each(["DROP COLUMN raw_deleted_at", "RENAME TO other_archive"])(
    "rejects other lifecycle ALTER actions: %s",
    (action) => {
      expect(
        runPolicy(
          createFixture({ migration: `ALTER TABLE pre_resolution_ingest_archive ${action};` }),
        ),
      ).toContain("alters the exact global pre-resolution lifecycle shape");
    },
  );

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
