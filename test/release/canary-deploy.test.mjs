import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildCanarySplitArgs,
  buildDeploymentsListArgs,
  buildFullDeployArgs,
  executeCanaryRamp,
  extractAssetPaths,
  recordPreviousVersions,
  runCanarySmokeGate,
  verifyWorkerVersionAffinity,
} from "../../scripts/release/canary-deploy.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const canaryScriptPath = path.join(repositoryRoot, "scripts/release/canary-deploy.mjs");

const WORKER_ORDER = [
  "relay_control",
  "processor",
  "report_auth_dns",
  "ingest",
  "app",
  "mcp",
  "relay",
];

const PREVIOUS_VERSIONS = {
  relay_control: "11111111-1111-4111-8111-111111111101",
  processor: "11111111-1111-4111-8111-111111111102",
  report_auth_dns: "11111111-1111-4111-8111-111111111103",
  ingest: "11111111-1111-4111-8111-111111111104",
  app: "11111111-1111-4111-8111-111111111105",
  mcp: "11111111-1111-4111-8111-111111111106",
  relay: "11111111-1111-4111-8111-111111111107",
};

const NEW_VERSIONS = {
  relay_control: "22222222-2222-4222-8222-222222222201",
  processor: "22222222-2222-4222-8222-222222222202",
  report_auth_dns: "22222222-2222-4222-8222-222222222203",
  ingest: "22222222-2222-4222-8222-222222222204",
  app: "22222222-2222-4222-8222-222222222205",
  mcp: "22222222-2222-4222-8222-222222222206",
  relay: "22222222-2222-4222-8222-222222222207",
};

const RELEASE_SHA = "a".repeat(40);
const tempDirectories = [];

function createScratchFixture({
  workers = WORKER_ORDER,
  previousVersions = PREVIOUS_VERSIONS,
  newVersions = NEW_VERSIONS,
  appHasAssets = false,
  clientIndexHtml = undefined,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "canary-deploy-test-"));
  tempDirectories.push(dir);

  const configPath = path.join(dir, "wrangler.resolved.json");
  const envConfig = Object.fromEntries(
    workers.map((worker) => [
      worker,
      {
        name: `synthetic-${worker}`,
        ...(worker === "app" && appHasAssets
          ? {
              assets: {
                directory: "./dist/client",
                binding: "ASSETS",
                not_found_handling: "single-page-application",
                run_worker_first: true,
              },
              routes: [{ pattern: "app.example.invalid", custom_domain: true }],
            }
          : {}),
      },
    ]),
  );
  writeFileSync(configPath, JSON.stringify({ env: envConfig }, null, 2));

  let clientIndexPath;
  if (clientIndexHtml !== undefined) {
    clientIndexPath = path.join(dir, "index.html");
    writeFileSync(clientIndexPath, clientIndexHtml);
  }

  const previousPath = path.join(dir, "previous-versions.json");
  const snapshot = {
    schemaVersion: 1,
    recordedAt: "2026-12-08T00:00:00.000Z",
    workers: Object.fromEntries(
      Object.entries(previousVersions).map(([worker, versionId]) => [
        worker,
        {
          versionId,
          percentage: versionId === null ? null : 100,
          splitActive: false,
        },
      ]),
    ),
  };
  writeFileSync(previousPath, JSON.stringify(snapshot, null, 2));

  for (const [worker, versionId] of Object.entries(newVersions)) {
    if (versionId !== undefined) {
      writeFileSync(path.join(dir, `${worker}-version-id`), `${versionId}\n`);
    }
  }

  return { dir, configPath, previousPath, clientIndexPath };
}

function validSmokeEnv() {
  return {
    E2E_BASE_URL: "https://app.example.invalid",
    E2E_ALLOWED_ORIGIN: "https://app.example.invalid",
    PUBLIC_BASE_URL: "https://public.example.invalid",
    CF_ACCESS_CLIENT_ID: "synthetic-client-id",
    CF_ACCESS_CLIENT_SECRET: "synthetic-client-secret",
  };
}

const SAMPLE_CANARY_HTML =
  '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-new123.css"><script type="module" src="/assets/index-new123.js"></script></head><body></body></html>';

function healthyFetcher() {
  return vi.fn(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/tls") {
      return new Response(null, {
        status: 405,
        headers: { allow: "POST", "cache-control": "no-store" },
      });
    }
    if (pathname === "/") {
      return new Response(SAMPLE_CANARY_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname === "/assets/index-new123.js") {
      return new Response("export {};", {
        status: 200,
        headers: { "content-type": "application/javascript; charset=utf-8" },
      });
    }
    if (pathname === "/assets/index-new123.css") {
      return new Response("body{}", {
        status: 200,
        headers: { "content-type": "text/css; charset=utf-8" },
      });
    }
    return new Response(null, { status: 200 });
  });
}

afterEach(() => {
  for (const dir of tempDirectories.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("wrangler CLI argument builders", () => {
  it("builds exact wrangler 4.x deployments list, 10%/90% split, and 100% deploy args", () => {
    const cwd = "/tmp/canary-scratch";
    const configPath = "/tmp/canary-scratch/wrangler.resolved.json";

    expect(buildDeploymentsListArgs({ cwd, configPath, worker: "app" })).toEqual([
      "--no-install",
      "wrangler",
      "deployments",
      "list",
      "--json",
      "--cwd",
      cwd,
      "--config",
      configPath,
      "--env",
      "app",
    ]);

    expect(
      buildCanarySplitArgs({
        cwd,
        configPath,
        worker: "app",
        previousVersionId: PREVIOUS_VERSIONS.app,
        newVersionId: NEW_VERSIONS.app,
        canaryPercentage: 10,
        message: "canary 10%",
      }),
    ).toEqual([
      "--no-install",
      "wrangler",
      "versions",
      "deploy",
      "--cwd",
      cwd,
      "--config",
      configPath,
      "--env",
      "app",
      "--version-id",
      PREVIOUS_VERSIONS.app,
      "--percentage",
      "90",
      "--version-id",
      NEW_VERSIONS.app,
      "--percentage",
      "10",
      "--message",
      "canary 10%",
      "--yes",
    ]);

    expect(
      buildFullDeployArgs({
        cwd,
        configPath,
        worker: "app",
        versionId: NEW_VERSIONS.app,
        message: "promote 100%",
      }),
    ).toEqual([
      "--no-install",
      "wrangler",
      "versions",
      "deploy",
      "--cwd",
      cwd,
      "--config",
      configPath,
      "--env",
      "app",
      "--version-id",
      NEW_VERSIONS.app,
      "--percentage",
      "100",
      "--message",
      "promote 100%",
      "--yes",
    ]);
  });
});

describe("recordPreviousVersions snapshot", () => {
  it("selects the latest deployment by created_on, handles existing splits, and marks missing workers as null", async () => {
    const { dir, configPath } = createScratchFixture({
      workers: ["processor", "app", "relay"],
    });
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      if (worker === "processor") {
        // Out-of-order created_on entries: must choose the newest one.
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "dep-2",
              created_on: "2026-12-08T12:00:00.000Z",
              versions: [{ version_id: PREVIOUS_VERSIONS.processor, percentage: 100 }],
            },
            {
              id: "dep-1",
              created_on: "2026-12-07T12:00:00.000Z",
              versions: [{ version_id: "00000000-0000-4000-8000-000000000001", percentage: 100 }],
            },
          ]),
          stderr: "",
        };
      }
      if (worker === "app") {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "dep-split",
              created_on: "2026-12-08T12:00:00.000Z",
              versions: [
                { version_id: "00000000-0000-4000-8000-000000000099", percentage: 10 },
                { version_id: PREVIOUS_VERSIONS.app, percentage: 90 },
              ],
            },
          ]),
          stderr: "",
        };
      }
      return {
        status: 1,
        stdout: "",
        stderr: "A request to the Cloudflare API failed. [code: 10007]",
      };
    });

    const snapshot = await recordPreviousVersions({
      cwd: dir,
      configPath,
      workers: ["processor", "app", "relay"],
      runWrangler,
    });

    expect(snapshot.workers).toEqual({
      processor: {
        versionId: PREVIOUS_VERSIONS.processor,
        percentage: 100,
        splitActive: false,
      },
      app: {
        versionId: PREVIOUS_VERSIONS.app,
        percentage: 90,
        splitActive: true,
      },
      relay: {
        versionId: null,
        percentage: null,
        splitActive: false,
      },
    });
  });

  it("fails closed on unexpected wrangler errors during snapshot", async () => {
    const { dir, configPath } = createScratchFixture({ workers: ["app"] });
    const runWrangler = vi.fn(() => ({
      status: 1,
      stdout: "",
      stderr: "Authentication error [code: 10000]",
    }));

    await expect(
      recordPreviousVersions({
        cwd: dir,
        configPath,
        workers: ["app"],
        runWrangler,
      }),
    ).rejects.toThrow(/snapshot.*app/iu);
  });
});

describe("runCanarySmokeGate", () => {
  it("pins half of authenticated probes to the new canary app version via Cloudflare-Workers-Version-Overrides and checks public readiness", async () => {
    const fetcher = healthyFetcher();

    const result = await runCanarySmokeGate({
      environment: validSmokeEnv(),
      fetcher,
      smokeSamples: 6,
      maxErrorRate: 0,
      appWorkerName: "synthetic-app",
      newAppVersionId: NEW_VERSIONS.app,
    });

    expect(result).toMatchObject({
      passed: true,
      totalSamples: 8,
      failedSamples: 0,
      errorRate: 0,
      pinnedSamples: 3,
      blendedSamples: 3,
      assetProbeChecked: true,
      assetProbePassed: true,
      publicProbeChecked: true,
      publicProbePassed: true,
    });

    const appCalls = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/v1/domains"));
    expect(appCalls).toHaveLength(6);
    const pinnedCalls = appCalls.filter(
      ([, init]) =>
        init.headers["Cloudflare-Workers-Version-Overrides"] ===
        `synthetic-app="${NEW_VERSIONS.app}"`,
    );
    expect(pinnedCalls).toHaveLength(3);
    for (const [, init] of appCalls) {
      expect(init.redirect).toBe("manual");
      expect(init.headers["CF-Access-Client-Id"]).toBe("synthetic-client-id");
      expect(init.headers["CF-Access-Client-Secret"]).toBe("synthetic-client-secret");
    }
  });

  it("refuses to send Access credentials when E2E_BASE_URL does not match E2E_ALLOWED_ORIGIN", async () => {
    const fetcher = healthyFetcher();
    const env = { ...validSmokeEnv(), E2E_BASE_URL: "https://other.example.invalid" };

    await expect(
      runCanarySmokeGate({
        environment: env,
        fetcher,
        smokeSamples: 2,
        maxErrorRate: 0,
      }),
    ).rejects.toThrow(/allowed origin/iu);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("executeCanaryRamp promotion, rollback, and edge cases", () => {
  it("happy path: identifies previous version, uploads new version, deploys 10%/90%, verifies smoke/error gate, and promotes to 100%", async () => {
    const { dir, configPath, previousPath } = createScratchFixture();
    const events = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const percentages = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--percentage") percentages.push(Number(args[i + 1]));
      }
      events.push({ action: "wrangler", worker, percentages, args });
      return { status: 0, stdout: "ok", stderr: "" };
    });
    const uploadVersion = vi.fn(async (worker) => {
      events.push({ action: "upload", worker });
      return NEW_VERSIONS[worker];
    });
    const fetcher = vi.fn(async (url, init) => {
      events.push({
        action: "probe",
        url: String(url),
        override: init?.headers?.["Cloudflare-Workers-Version-Overrides"] ?? null,
      });
      if (String(url).endsWith("/v1/tls")) {
        return new Response(null, {
          status: 405,
          headers: { allow: "POST", "cache-control": "no-store" },
        });
      }
      return new Response(null, { status: 200 });
    });

    const result = await executeCanaryRamp({
      cwd: dir,
      configPath,
      workers: WORKER_ORDER,
      previousVersionsPath: previousPath,
      uploadVersion,
      canaryPercentage: 10,
      smokeSamples: 4,
      maxErrorRate: 0,
      settleMs: 0,
      releaseSha: RELEASE_SHA,
      environment: validSmokeEnv(),
      runWrangler,
      fetcher,
    });

    expect(result.status).toBe("promoted");
    expect(result.promotedWorkers).toEqual(WORKER_ORDER);
    expect(result.rolledBackWorkers).toEqual([]);
    expect(result.smoke.passed).toBe(true);

    // Ordering proof: 7 uploads -> 7 90/10 splits -> 5 probes (4 app + 1 public) -> 7 100% promotions.
    const uploadEvents = events.slice(0, 7);
    const splitEvents = events.slice(7, 14);
    const probeEvents = events.slice(14, 19);
    const promoteEvents = events.slice(19, 26);

    expect(uploadEvents.map((e) => e.worker)).toEqual(WORKER_ORDER);
    expect(splitEvents.map((e) => [e.worker, e.percentages])).toEqual(
      WORKER_ORDER.map((w) => [w, [90, 10]]),
    );
    expect(probeEvents.every((e) => e.action === "probe")).toBe(true);
    expect(probeEvents.some((e) => e.override === `synthetic-app="${NEW_VERSIONS.app}"`)).toBe(
      true,
    );
    expect(promoteEvents.map((e) => [e.worker, e.percentages])).toEqual(
      WORKER_ORDER.map((w) => [w, [100]]),
    );
    // Confirm promoted version IDs are the NEW versions.
    for (const [index, event] of promoteEvents.entries()) {
      expect(event.args).toContain(NEW_VERSIONS[WORKER_ORDER[index]]);
    }
  });

  it("rollback path: automatically rolls back all workers in reverse order to 100% previous when smoke check fails at 10%", async () => {
    const { dir, configPath, previousPath } = createScratchFixture();
    const deployedCalls = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const versions = [];
      const percentages = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--version-id") versions.push(args[i + 1]);
        if (args[i] === "--percentage") percentages.push(Number(args[i + 1]));
      }
      deployedCalls.push({ worker, versions, percentages });
      return { status: 0, stdout: "ok", stderr: "" };
    });
    const textSpy = vi.fn(() => Promise.reject(new Error("response body must not be read")));
    const fetcher = vi.fn(async () => ({ ok: false, status: 500, text: textSpy }));

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: WORKER_ORDER,
        versionDir: dir,
        previousVersionsPath: previousPath,
        canaryPercentage: 10,
        smokeSamples: 4,
        maxErrorRate: 0,
        settleMs: 0,
        releaseSha: RELEASE_SHA,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher,
      }),
    ).rejects.toThrow(/rolled back.*7 worker/iu);

    expect(textSpy).not.toHaveBeenCalled();

    // First 7 calls: 90/10 canary split in forward order.
    expect(deployedCalls.slice(0, 7)).toEqual(
      WORKER_ORDER.map((worker) => ({
        worker,
        versions: [PREVIOUS_VERSIONS[worker], NEW_VERSIONS[worker]],
        percentages: [90, 10],
      })),
    );
    // Next 7 calls: 100% rollback to PREVIOUS version in REVERSE dependency order.
    expect(deployedCalls.slice(7)).toEqual(
      [...WORKER_ORDER].reverse().map((worker) => ({
        worker,
        versions: [PREVIOUS_VERSIONS[worker]],
        percentages: [100],
      })),
    );
  });

  it("rollback path: rolls back when error-rate exceeds maxErrorRate threshold and promotes when within threshold", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["app"],
      previousVersions: { app: PREVIOUS_VERSIONS.app },
      newVersions: { app: NEW_VERSIONS.app },
    });

    // 2 errors out of 10 app samples = 20% > 10% threshold -> rollback.
    let callIndex = 0;
    const failingFetcher = vi.fn(async () => {
      callIndex += 1;
      return new Response(null, { status: callIndex <= 2 ? 503 : 200 });
    });
    const runWranglerFail = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        canaryPercentage: 10,
        smokeSamples: 10,
        maxErrorRate: 0.1,
        settleMs: 0,
        environment: {
          E2E_BASE_URL: "https://app.example.invalid",
          E2E_ALLOWED_ORIGIN: "https://app.example.invalid",
          CF_ACCESS_CLIENT_ID: "synthetic-client-id",
          CF_ACCESS_CLIENT_SECRET: "synthetic-client-secret",
        },
        runWrangler: runWranglerFail,
        fetcher: failingFetcher,
      }),
    ).rejects.toThrow(/error rate/iu);

    // Last call must be rollback to PREVIOUS_VERSIONS.app at 100%.
    expect(runWranglerFail).toHaveBeenCalledTimes(2);
    expect(runWranglerFail.mock.calls[1][0]).toContain(PREVIOUS_VERSIONS.app);
    expect(runWranglerFail.mock.calls[1][0]).toContain("100");

    // 1 error out of 10 app samples = 10% <= 10% threshold -> promote.
    let okIndex = 0;
    const passingFetcher = vi.fn(async () => {
      okIndex += 1;
      return new Response(null, { status: okIndex === 1 ? 503 : 200 });
    });
    const runWranglerPass = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));

    const promoted = await executeCanaryRamp({
      cwd: dir,
      configPath,
      workers: ["app"],
      versionDir: dir,
      previousVersionsPath: previousPath,
      canaryPercentage: 10,
      smokeSamples: 10,
      maxErrorRate: 0.1,
      settleMs: 0,
      environment: {
        E2E_BASE_URL: "https://app.example.invalid",
        E2E_ALLOWED_ORIGIN: "https://app.example.invalid",
        CF_ACCESS_CLIENT_ID: "synthetic-client-id",
        CF_ACCESS_CLIENT_SECRET: "synthetic-client-secret",
      },
      runWrangler: runWranglerPass,
      fetcher: passingFetcher,
    });
    expect(promoted.status).toBe("promoted");
    expect(runWranglerPass.mock.calls[1][0]).toContain(NEW_VERSIONS.app);
  });

  it("edge case: handles first-ever deploy (all previous versions null) directly at 100%", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["processor", "app"],
      previousVersions: { processor: null, app: null },
      newVersions: { processor: NEW_VERSIONS.processor, app: NEW_VERSIONS.app },
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const fetcher = healthyFetcher();

    const result = await executeCanaryRamp({
      cwd: dir,
      configPath,
      workers: ["processor", "app"],
      versionDir: dir,
      previousVersionsPath: previousPath,
      canaryPercentage: 10,
      smokeSamples: 4,
      maxErrorRate: 0,
      settleMs: 0,
      environment: validSmokeEnv(),
      runWrangler,
      fetcher,
    });

    expect(result.status).toBe("initial-deploy");
    expect(result.bootstrapWorkers).toEqual(["processor", "app"]);
    expect(runWrangler).toHaveBeenCalledTimes(2);
    expect(runWrangler.mock.calls[0][0]).toContain("100");
    expect(runWrangler.mock.calls[1][0]).toContain("100");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("edge case: refuses missing version ID, malformed UUID, or identical previous/new version ID before touching any worker", async () => {
    const missingFixture = createScratchFixture({
      workers: ["processor", "app"],
      previousVersions: { processor: PREVIOUS_VERSIONS.processor, app: PREVIOUS_VERSIONS.app },
      newVersions: { processor: NEW_VERSIONS.processor },
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));

    await expect(
      executeCanaryRamp({
        cwd: missingFixture.dir,
        configPath: missingFixture.configPath,
        workers: ["processor", "app"],
        versionDir: missingFixture.dir,
        previousVersionsPath: missingFixture.previousPath,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/missing.*app/iu);
    expect(runWrangler).not.toHaveBeenCalled();

    const sameVersionFixture = createScratchFixture({
      workers: ["app"],
      previousVersions: { app: PREVIOUS_VERSIONS.app },
      newVersions: { app: PREVIOUS_VERSIONS.app },
    });

    await expect(
      executeCanaryRamp({
        cwd: sameVersionFixture.dir,
        configPath: sameVersionFixture.configPath,
        workers: ["app"],
        versionDir: sameVersionFixture.dir,
        previousVersionsPath: sameVersionFixture.previousPath,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/identical/iu);
    expect(runWrangler).not.toHaveBeenCalled();
  });

  it("edge case: rolls back already-split workers on partial split failure and never proceeds to remaining workers", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["relay_control", "processor", "ingest", "app"],
      previousVersions: {
        relay_control: PREVIOUS_VERSIONS.relay_control,
        processor: PREVIOUS_VERSIONS.processor,
        ingest: PREVIOUS_VERSIONS.ingest,
        app: PREVIOUS_VERSIONS.app,
      },
      newVersions: {
        relay_control: NEW_VERSIONS.relay_control,
        processor: NEW_VERSIONS.processor,
        ingest: NEW_VERSIONS.ingest,
        app: NEW_VERSIONS.app,
      },
    });
    const calls = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const isSplit = args.includes("90");
      calls.push({ worker, phase: isSplit ? "split" : "rollback" });
      if (worker === "ingest" && isSplit) {
        return { status: 1, stdout: "", stderr: "simulated split failure" };
      }
      return { status: 0, stdout: "ok", stderr: "" };
    });

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["relay_control", "processor", "ingest", "app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        settleMs: 0,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/partial.*split.*ingest.*rolled back/iu);

    expect(calls).toEqual([
      { worker: "relay_control", phase: "split" },
      { worker: "processor", phase: "split" },
      { worker: "ingest", phase: "split" },
      { worker: "ingest", phase: "rollback" },
      { worker: "processor", phase: "rollback" },
      { worker: "relay_control", phase: "rollback" },
    ]);
  });

  it("edge case: rolls back the first Worker itself when its split command fails or times out", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["relay_control", "processor"],
      previousVersions: {
        relay_control: PREVIOUS_VERSIONS.relay_control,
        processor: PREVIOUS_VERSIONS.processor,
      },
      newVersions: {
        relay_control: NEW_VERSIONS.relay_control,
        processor: NEW_VERSIONS.processor,
      },
    });
    const calls = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const isSplit = args.includes("90");
      calls.push({ worker, phase: isSplit ? "split" : "rollback" });
      if (worker === "relay_control" && isSplit) {
        return { status: null, stdout: "", stderr: "", error: new Error("ETIMEDOUT") };
      }
      return { status: 0, stdout: "ok", stderr: "" };
    });

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["relay_control", "processor"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        settleMs: 0,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/partial.*split.*relay_control.*rolled back 1 worker.*relay_control/iu);

    expect(calls).toEqual([
      { worker: "relay_control", phase: "split" },
      { worker: "relay_control", phase: "rollback" },
    ]);
  });

  it("edge case: surfaces failed rollback loudly and still attempts rollback for all remaining workers", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["relay_control", "processor", "app"],
      previousVersions: {
        relay_control: PREVIOUS_VERSIONS.relay_control,
        processor: PREVIOUS_VERSIONS.processor,
        app: PREVIOUS_VERSIONS.app,
      },
      newVersions: {
        relay_control: NEW_VERSIONS.relay_control,
        processor: NEW_VERSIONS.processor,
        app: NEW_VERSIONS.app,
      },
    });
    const rollbackAttempts = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const isSplit = args.includes("90");
      if (!isSplit) {
        rollbackAttempts.push(worker);
        if (worker === "processor") {
          return { status: 1, stdout: "", stderr: "simulated rollback API failure" };
        }
      }
      return { status: 0, stdout: "ok", stderr: "" };
    });
    const failingFetcher = vi.fn(async () => new Response(null, { status: 500 }));

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["relay_control", "processor", "app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        smokeSamples: 2,
        maxErrorRate: 0,
        settleMs: 0,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: failingFetcher,
      }),
    ).rejects.toThrow(/CRITICAL.*rollback failed.*processor/iu);

    // Must still attempt rollback for relay_control even though processor rollback failed.
    expect(rollbackAttempts).toEqual(["app", "processor", "relay_control"]);
  });

  it("edge case: rolls back all ramped workers if 100% promotion fails mid-way", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["relay_control", "processor", "app"],
      previousVersions: {
        relay_control: PREVIOUS_VERSIONS.relay_control,
        processor: PREVIOUS_VERSIONS.processor,
        app: PREVIOUS_VERSIONS.app,
      },
      newVersions: {
        relay_control: NEW_VERSIONS.relay_control,
        processor: NEW_VERSIONS.processor,
        app: NEW_VERSIONS.app,
      },
    });
    const log = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const isSplit = args.includes("90");
      const isNew = args.includes(NEW_VERSIONS[worker]);
      const kind = isSplit ? "split" : isNew ? "promote" : "rollback";
      log.push({ worker, kind });
      if (worker === "processor" && kind === "promote") {
        return { status: 1, stdout: "", stderr: "simulated promote failure" };
      }
      return { status: 0, stdout: "ok", stderr: "" };
    });

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["relay_control", "processor", "app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        smokeSamples: 2,
        maxErrorRate: 0,
        settleMs: 0,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/promotion failed.*processor.*rolled back/iu);

    expect(log).toEqual([
      { worker: "relay_control", kind: "split" },
      { worker: "processor", kind: "split" },
      { worker: "app", kind: "split" },
      { worker: "relay_control", kind: "promote" },
      { worker: "processor", kind: "promote" },
      { worker: "app", kind: "rollback" },
      { worker: "processor", kind: "rollback" },
      { worker: "relay_control", kind: "rollback" },
    ]);
  });

  it("edge case: rolls back existing workers and explicitly reports unrollbackable first-ever workers on mixed-deploy smoke failure", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["processor", "app", "relay"],
      previousVersions: {
        processor: PREVIOUS_VERSIONS.processor,
        app: PREVIOUS_VERSIONS.app,
        relay: null,
      },
      newVersions: {
        processor: NEW_VERSIONS.processor,
        app: NEW_VERSIONS.app,
        relay: NEW_VERSIONS.relay,
      },
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const failingPublicFetcher = vi.fn(async (url) => {
      if (String(url).endsWith("/v1/tls")) {
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 200 });
    });

    let caught;
    try {
      await executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["processor", "app", "relay"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        smokeSamples: 2,
        maxErrorRate: 0.5,
        settleMs: 0,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: failingPublicFetcher,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toMatch(
      /rolled back 2 worker.*app, processor.*First-ever workers.*relay/iu,
    );
    expect(caught.report).toMatchObject({
      status: "rolled-back",
      bootstrapWorkers: ["relay"],
      rolledBackWorkers: ["app", "processor"],
      unrollbackableWorkers: ["relay"],
      failedRollbacks: [],
    });
    expect(caught.report.smoke.publicProbePassed).toBe(false);
  });

  it("edge case: rejects missing previous-versions entry before touching any worker", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["processor", "app"],
      previousVersions: { processor: PREVIOUS_VERSIONS.processor },
      newVersions: { processor: NEW_VERSIONS.processor, app: NEW_VERSIONS.app },
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["processor", "app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        environment: validSmokeEnv(),
        runWrangler,
        fetcher: healthyFetcher(),
      }),
    ).rejects.toThrow(/missing required Worker entry: app/iu);
    expect(runWrangler).not.toHaveBeenCalled();
  });

  it("edge case: triggers automated rollback on network error during smoke probing", async () => {
    const { dir, configPath, previousPath } = createScratchFixture({
      workers: ["app"],
      previousVersions: { app: PREVIOUS_VERSIONS.app },
      newVersions: { app: NEW_VERSIONS.app },
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const throwingFetcher = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        smokeSamples: 2,
        maxErrorRate: 0,
        settleMs: 0,
        environment: {
          E2E_BASE_URL: "https://app.example.invalid",
          E2E_ALLOWED_ORIGIN: "https://app.example.invalid",
          CF_ACCESS_CLIENT_ID: "synthetic-client-id",
          CF_ACCESS_CLIENT_SECRET: "synthetic-client-secret",
        },
        runWrangler,
        fetcher: throwingFetcher,
      }),
    ).rejects.toThrow(/rolled back 1 worker.*app/iu);
    expect(runWrangler).toHaveBeenCalledTimes(2);
    expect(runWrangler.mock.calls[1][0]).toContain(PREVIOUS_VERSIONS.app);
  });
});

describe("CLI --dry-run proof for promotion and rollback", () => {
  it("proves 10% -> smoke pass -> 100% promotion cleanly in CLI --dry-run mode", () => {
    const { dir, configPath, previousPath } = createScratchFixture();
    const result = spawnSync(
      process.execPath,
      [
        canaryScriptPath,
        "ramp",
        "--dry-run",
        "--dry-run-smoke-outcome",
        "pass",
        "--cwd",
        dir,
        "--config",
        configPath,
        "--workers",
        WORKER_ORDER.join(","),
        "--version-dir",
        dir,
        "--previous-versions",
        previousPath,
        "--canary-percentage",
        "10",
        "--smoke-samples",
        "6",
        "--max-error-rate",
        "0",
        "--settle-ms",
        "0",
        "--release-sha",
        RELEASE_SHA,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );

    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      dryRun: true,
      status: "promoted",
      canaryPercentage: 10,
      promotedWorkers: WORKER_ORDER,
      rolledBackWorkers: [],
    });
    expect(report.smoke.passed).toBe(true);
  });

  it("proves 10% -> smoke failure -> automated 100% rollback in reverse order in CLI --dry-run mode", () => {
    const { dir, configPath, previousPath } = createScratchFixture();
    const result = spawnSync(
      process.execPath,
      [
        canaryScriptPath,
        "ramp",
        "--dry-run",
        "--dry-run-smoke-outcome",
        "fail",
        "--cwd",
        dir,
        "--config",
        configPath,
        "--workers",
        WORKER_ORDER.join(","),
        "--version-dir",
        dir,
        "--previous-versions",
        previousPath,
        "--canary-percentage",
        "10",
        "--smoke-samples",
        "6",
        "--max-error-rate",
        "0",
        "--settle-ms",
        "0",
        "--release-sha",
        RELEASE_SHA,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );

    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      dryRun: true,
      status: "rolled-back",
      canaryPercentage: 10,
      promotedWorkers: [],
      rolledBackWorkers: [...WORKER_ORDER].reverse(),
      failedRollbacks: [],
    });
    expect(report.smoke.passed).toBe(false);
    expect(result.stderr).toMatch(/rolled back/iu);
  });
});

describe("dashboard asset version-skew protection and version affinity", () => {
  it("verifies an enabled http_request_late_transform rule setting Cloudflare-Workers-Version-Key", async () => {
    const config = {
      env: {
        app: {
          name: "synthetic-app",
          routes: [{ pattern: "app.example.invalid", custom_domain: true }],
        },
      },
    };
    const fetcher = vi.fn(async (url) => {
      const target = String(url);
      if (target.includes("/workers/domains?")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [
              {
                hostname: "app.example.invalid",
                service: "synthetic-app",
                zone_id: "zone-123",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.includes("/zones/zone-123/rulesets/phases/http_request_late_transform/entrypoint")
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              rules: [
                {
                  enabled: true,
                  action: "rewrite",
                  expression: 'http.host eq "app.example.invalid"',
                  action_parameters: {
                    headers: {
                      "Cloudflare-Workers-Version-Key": {
                        operation: "set",
                        expression: 'http.request.cookies["CF_Authorization"][0]',
                      },
                    },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });

    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher,
      }),
    ).resolves.toEqual({ verified: true, hostnameCount: 1 });
  });

  it("reports unverified affinity when the Transform Rule is missing, disabled, or Rulesets Read returns 403", async () => {
    const config = {
      env: {
        app: {
          name: "synthetic-app",
          routes: [{ pattern: "app.example.invalid", custom_domain: true }],
        },
      },
    };
    const domainResponse = () =>
      new Response(
        JSON.stringify({
          success: true,
          result: [
            { hostname: "app.example.invalid", service: "synthetic-app", zone_id: "zone-1" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const forbiddenFetcher = vi.fn(async (url) =>
      String(url).includes("/workers/domains?")
        ? domainResponse()
        : new Response("forbidden", { status: 403 }),
    );
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: forbiddenFetcher,
      }),
    ).resolves.toEqual({ verified: false, reason: "ruleset-lookup-http-403" });

    const disabledRuleFetcher = vi.fn(async (url) =>
      String(url).includes("/workers/domains?")
        ? domainResponse()
        : new Response(
            JSON.stringify({
              success: true,
              result: {
                rules: [
                  {
                    enabled: false,
                    action: "rewrite",
                    expression: 'http.host eq "app.example.invalid"',
                    action_parameters: {
                      headers: {
                        "Cloudflare-Workers-Version-Key": {
                          operation: "set",
                          expression: 'http.request.cookies["CF_Authorization"][0]',
                        },
                      },
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
    );
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: disabledRuleFetcher,
      }),
    ).resolves.toEqual({ verified: false, reason: "missing-version-key-transform-rule" });

    // Path-restricted or compound predicates must be rejected so HTML and hashed assets
    // are guaranteed to receive the affinity key before enabling a 10% split.
    for (const restrictedExpression of [
      'http.host eq "app.example.invalid" and http.request.uri.path eq "/api/v1/domains"',
      '(http.host eq "app.example.invalid") and (http.request.uri.path contains "/api/")',
      'http.host eq "other.example.invalid"',
      'not (http.host eq "app.example.invalid")',
    ]) {
      const restrictedFetcher = vi.fn(async (url) =>
        String(url).includes("/workers/domains?")
          ? domainResponse()
          : new Response(
              JSON.stringify({
                success: true,
                result: {
                  rules: [
                    {
                      enabled: true,
                      action: "rewrite",
                      expression: restrictedExpression,
                      action_parameters: {
                        headers: {
                          "Cloudflare-Workers-Version-Key": {
                            operation: "set",
                            expression: 'http.request.cookies["CF_Authorization"][0]',
                          },
                        },
                      },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
      );
      await expect(
        verifyWorkerVersionAffinity({
          config,
          worker: "app",
          accountId: "a".repeat(32),
          token: "synthetic-token",
          fetcher: restrictedFetcher,
        }),
        restrictedExpression,
      ).resolves.toEqual({ verified: false, reason: "missing-version-key-transform-rule" });
    }

    // Parenthesised whole-hostname and zone-wide `true` expressions are accepted.
    for (const wholeHostExpression of ['(http.host eq "app.example.invalid")', "true"]) {
      const wholeHostFetcher = vi.fn(async (url) =>
        String(url).includes("/workers/domains?")
          ? domainResponse()
          : new Response(
              JSON.stringify({
                success: true,
                result: {
                  rules: [
                    {
                      enabled: true,
                      action: "rewrite",
                      expression: wholeHostExpression,
                      action_parameters: {
                        headers: {
                          "Cloudflare-Workers-Version-Key": {
                            operation: "set",
                            expression: 'http.request.cookies["CF_Authorization"][0]',
                          },
                        },
                      },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
      );
      await expect(
        verifyWorkerVersionAffinity({
          config,
          worker: "app",
          accountId: "a".repeat(32),
          token: "synthetic-token",
          fetcher: wholeHostFetcher,
        }),
        wholeHostExpression,
      ).resolves.toEqual({ verified: true, hostnameCount: 1 });
    }
  });

  function createAffinityRulesetFetcher(
    rules,
    { hostname = "app.example.invalid", service = "synthetic-app", zoneId = "zone-123" } = {},
  ) {
    return vi.fn(async (url) => {
      const target = String(url);
      if (target.includes("/workers/domains?")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ hostname, service, zone_id: zoneId }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        target.includes(`/zones/${zoneId}/rulesets/phases/http_request_late_transform/entrypoint`)
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            result: { rules },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });
  }

  it("rejects request-specific, mixed, static, and malformed Cloudflare-Workers-Version-Key expressions", async () => {
    const config = {
      env: {
        app: {
          name: "synthetic-app",
          routes: [{ pattern: "app.example.invalid", custom_domain: true }],
        },
      },
    };

    const rejectedExpressions = [
      // Request-specific fields vary between HTML navigation and hashed /assets/* fetches.
      "http.request.uri.path",
      "http.request.uri.query",
      "http.request.full_uri",
      "http.request.uri",
      'http.request.uri.args["tab"][0]',
      "http.request.method",
      'http.request.headers["accept"][0]',
      'http.request.headers["sec-fetch-dest"][0]',
      'http.request.headers["referer"][0]',
      "http.referer",
      "http.host",
      "cf.ray_id",
      "cf.random_seed",
      "http.request.timestamp.sec",
      "ip.src.country",
      "uuidv4(cf.random_seed)",
      // Mixed expressions combining browser-stable fields with request-specific fields.
      "concat(ip.src, http.request.uri.path)",
      'concat(to_string(ip.src), "-", http.request.uri.path)',
      'concat(http.request.cookies["CF_Authorization"][0], http.request.uri.query)',
      'coalesce(http.request.cookies["CF_Authorization"][0], http.request.uri.path)',
      'coalesce(http.request.cookies["CF_Authorization"][0], http.request.headers["x-request-id"][0])',
      'coalesce(http.request.cookies["CF_Authorization"][0], cf.ray_id)',
      'regex_replace(http.cookie, http.request.uri.path, "x")',
      "http.request.cookies[http.request.uri.path][0]",
      "substring(http.cookie, 0, len(http.request.uri.path))",
      // Static, constant, shadowed, or degenerate keys defeat canary splitting.
      '"constant-version-key"',
      'r#"constant-version-key"#',
      'concat("v1:", "static")',
      'coalesce("ip.src", "http.cookie")',
      'coalesce("static-fallback", http.request.cookies["CF_Authorization"][0])',
      "to_string(cidr(ip.src, 0, 0))",
      // Malformed, non-scalar, or disallowed syntax.
      "http.request.cookies",
      'http.request.cookies[""][0]',
      'http.request.cookies["CF_Authorization"][-1]',
      'http.request.cookies["CF_Authorization"][*]',
      'http.request.cookies["CF_Authorization"][0][0]',
      'http.cookie eq "CF_Authorization"',
      "http.cookie; http.request.uri.path",
      "unknown_fn(ip.src)",
      "coalesce()",
      'to_string(ip.src, "extra")',
      'regex_replace(http.cookie, "abc")',
      "to_string(ip.src",
    ];

    for (const headerExpression of rejectedExpressions) {
      const fetcher = createAffinityRulesetFetcher([
        {
          enabled: true,
          action: "rewrite",
          expression: 'http.host eq "app.example.invalid"',
          action_parameters: {
            headers: {
              "Cloudflare-Workers-Version-Key": {
                operation: "set",
                expression: headerExpression,
              },
            },
          },
        },
      ]);
      await expect(
        verifyWorkerVersionAffinity({
          config,
          worker: "app",
          accountId: "a".repeat(32),
          token: "synthetic-token",
          fetcher,
        }),
        headerExpression,
      ).resolves.toEqual({ verified: false, reason: "unstable-version-key-expression" });
    }

    // Static `value` header configuration (no dynamic expression) must also be rejected.
    const staticValueFetcher = createAffinityRulesetFetcher([
      {
        enabled: true,
        action: "rewrite",
        expression: 'http.host eq "app.example.invalid"',
        action_parameters: {
          headers: {
            "Cloudflare-Workers-Version-Key": {
              operation: "set",
              value: "fixed-static-key",
            },
          },
        },
      },
    ]);
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: staticValueFetcher,
      }),
    ).resolves.toEqual({ verified: false, reason: "unstable-version-key-expression" });
  });

  it("accepts genuine browser-stable cookie and IP Cloudflare-Workers-Version-Key expressions", async () => {
    const config = {
      env: {
        app: {
          name: "synthetic-app",
          routes: [{ pattern: "app.example.invalid", custom_domain: true }],
        },
      },
    };

    const acceptedExpressions = [
      'http.request.cookies["CF_Authorization"][0]',
      'http.request.cookies["CF_Authorization"]',
      'http.request.cookies[r#"CF_Authorization"#][0]',
      "http.cookie",
      "ip.src",
      "to_string(ip.src)",
      'coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src))',
      'coalesce(http.request.cookies["CF_Authorization"][0], "anonymous")',
      'concat("v1:", coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src)))',
      'regex_replace(http.cookie, r#"(?:^|;\\s*)CF_Authorization=([^;]+).*"#, "${1}")',
      'regex_replace(http.cookie, ".*CF_Authorization=([^;]+).*", "${1}")',
      'lower(substring(http.request.cookies["CF_Authorization"][0], 0, 32))',
      "upper(substring(http.cookie, -16))",
      'concat("len=", to_string(len(http.cookie)), ":", to_string(ip.src))',
      "to_string(cidr(ip.src, 24, 48))",
      'encode_base64(sha256(coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src))))',
      'url_decode(http.request.cookies["session_id"][0])',
      '(coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src)))',
    ];

    for (const headerExpression of acceptedExpressions) {
      const fetcher = createAffinityRulesetFetcher([
        {
          enabled: true,
          action: "rewrite",
          expression: 'http.host eq "app.example.invalid"',
          action_parameters: {
            headers: {
              "Cloudflare-Workers-Version-Key": {
                operation: "set",
                expression: headerExpression,
              },
            },
          },
        },
      ]);
      await expect(
        verifyWorkerVersionAffinity({
          config,
          worker: "app",
          accountId: "a".repeat(32),
          token: "synthetic-token",
          fetcher,
        }),
        headerExpression,
      ).resolves.toEqual({ verified: true, hostnameCount: 1 });
    }
  });

  it("invalidates affinity when a later enabled rule clobbers or removes Cloudflare-Workers-Version-Key, while ignoring rules for other hostnames", async () => {
    const config = {
      env: {
        app: {
          name: "synthetic-app",
          routes: [{ pattern: "app.example.invalid", custom_domain: true }],
        },
      },
    };
    const validRule = {
      enabled: true,
      action: "rewrite",
      expression: 'http.host eq "app.example.invalid"',
      action_parameters: {
        headers: {
          "Cloudflare-Workers-Version-Key": {
            operation: "set",
            expression: 'http.request.cookies["CF_Authorization"][0]',
          },
        },
      },
    };

    // A later rule targeting a distinct hostname does not affect app.example.invalid.
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: createAffinityRulesetFetcher([
          validRule,
          {
            enabled: true,
            action: "rewrite",
            expression: 'http.host eq "other.example.invalid"',
            action_parameters: {
              headers: {
                "Cloudflare-Workers-Version-Key": {
                  operation: "set",
                  expression: "http.request.uri.path",
                },
              },
            },
          },
        ]),
      }),
    ).resolves.toEqual({ verified: true, hostnameCount: 1 });

    // A later overlapping rule overriding the header with a request-specific expression invalidates affinity.
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: createAffinityRulesetFetcher([
          validRule,
          {
            enabled: true,
            action: "rewrite",
            expression:
              'http.host eq "app.example.invalid" and http.request.uri.path contains "/assets/"',
            action_parameters: {
              headers: {
                "Cloudflare-Workers-Version-Key": {
                  operation: "set",
                  expression: "http.request.uri.path",
                },
              },
            },
          },
        ]),
      }),
    ).resolves.toEqual({ verified: false, reason: "unstable-version-key-expression" });

    // A later rule removing the header invalidates affinity.
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: createAffinityRulesetFetcher([
          validRule,
          {
            enabled: true,
            action: "rewrite",
            expression: "true",
            action_parameters: {
              headers: {
                "Cloudflare-Workers-Version-Key": {
                  operation: "remove",
                },
              },
            },
          },
        ]),
      }),
    ).resolves.toEqual({ verified: false, reason: "missing-version-key-transform-rule" });

    // A later whole-hostname rule with a browser-stable expression supersedes an earlier unstable rule.
    await expect(
      verifyWorkerVersionAffinity({
        config,
        worker: "app",
        accountId: "a".repeat(32),
        token: "synthetic-token",
        fetcher: createAffinityRulesetFetcher([
          {
            enabled: true,
            action: "rewrite",
            expression: 'http.host eq "app.example.invalid"',
            action_parameters: {
              headers: {
                "Cloudflare-Workers-Version-Key": {
                  operation: "set",
                  expression: "http.request.uri.path",
                },
              },
            },
          },
          validRule,
        ]),
      }),
    ).resolves.toEqual({ verified: true, hostnameCount: 1 });
  });

  it("falls back to 0% app canary when live ruleset verification rejects a request-specific expression, and splits at 10% for a browser-stable expression", async () => {
    const runRampWithHeaderExpression = async (headerExpression) => {
      const { dir, configPath, previousPath, clientIndexPath } = createScratchFixture({
        appHasAssets: true,
        clientIndexHtml: SAMPLE_CANARY_HTML,
      });
      const splitSpecs = [];
      const runWrangler = vi.fn((args) => {
        const worker = args[args.indexOf("--env") + 1];
        const percentages = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === "--percentage") percentages.push(Number(args[i + 1]));
        }
        if (percentages.length === 2) splitSpecs.push({ worker, percentages });
        return { status: 0, stdout: "ok", stderr: "" };
      });
      const rulesetFetcher = createAffinityRulesetFetcher([
        {
          enabled: true,
          action: "rewrite",
          expression: 'http.host eq "app.example.invalid"',
          action_parameters: {
            headers: {
              "Cloudflare-Workers-Version-Key": {
                operation: "set",
                expression: headerExpression,
              },
            },
          },
        },
      ]);
      const probeFetcher = healthyFetcher();
      const combinedFetcher = vi.fn(async (url, init) => {
        const target = String(url);
        if (target.startsWith("https://api.cloudflare.com/")) {
          return rulesetFetcher(url, init);
        }
        return probeFetcher(url, init);
      });

      const result = await executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: WORKER_ORDER,
        versionDir: dir,
        previousVersionsPath: previousPath,
        clientIndexPath,
        canaryPercentage: 10,
        smokeSamples: 4,
        maxErrorRate: 0,
        settleMs: 0,
        releaseSha: RELEASE_SHA,
        environment: {
          ...validSmokeEnv(),
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          CLOUDFLARE_API_TOKEN: "synthetic-token",
        },
        runWrangler,
        fetcher: combinedFetcher,
      });

      return { result, splitSpecs };
    };

    const unstable = await runRampWithHeaderExpression("http.request.uri.path");
    expect(unstable.result.status).toBe("promoted");
    expect(unstable.result.assetAffinity.app).toEqual({
      verified: false,
      reason: "unstable-version-key-expression",
      effectiveCanaryPercentage: 0,
    });
    expect(unstable.splitSpecs).toEqual(
      WORKER_ORDER.map((worker) => ({
        worker,
        percentages: worker === "app" ? [100, 0] : [90, 10],
      })),
    );
    expect(unstable.result.smoke.affinityProbeChecked).toBe(false);

    const stable = await runRampWithHeaderExpression(
      'coalesce(http.request.cookies["CF_Authorization"][0], to_string(ip.src))',
    );
    expect(stable.result.status).toBe("promoted");
    expect(stable.result.assetAffinity.app).toEqual({
      verified: true,
      reason: "verified",
      effectiveCanaryPercentage: 10,
    });
    expect(stable.splitSpecs).toEqual(
      WORKER_ORDER.map((worker) => ({ worker, percentages: [90, 10] })),
    );
    expect(stable.result.smoke.affinityProbeChecked).toBe(true);
  });

  it("stages asset-bearing app at 0% (override-targeted canary) when edge version affinity is unverified, preventing live browser asset skew", async () => {
    const { dir, configPath, previousPath, clientIndexPath } = createScratchFixture({
      appHasAssets: true,
      clientIndexHtml: SAMPLE_CANARY_HTML,
    });
    const splitSpecs = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const percentages = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--percentage") percentages.push(Number(args[i + 1]));
      }
      if (percentages.length === 2) {
        splitSpecs.push({ worker, percentages });
      }
      return { status: 0, stdout: "ok", stderr: "" };
    });
    const fetcher = healthyFetcher();

    const result = await executeCanaryRamp({
      cwd: dir,
      configPath,
      workers: WORKER_ORDER,
      versionDir: dir,
      previousVersionsPath: previousPath,
      clientIndexPath,
      canaryPercentage: 10,
      smokeSamples: 4,
      maxErrorRate: 0,
      settleMs: 0,
      releaseSha: RELEASE_SHA,
      environment: validSmokeEnv(),
      verifyVersionAffinity: async () => ({
        verified: false,
        reason: "missing-version-key-transform-rule",
      }),
      runWrangler,
      fetcher,
    });

    expect(result.status).toBe("promoted");
    expect(result.assetAffinity.app).toEqual({
      verified: false,
      reason: "missing-version-key-transform-rule",
      effectiveCanaryPercentage: 0,
    });
    // Non-asset workers split 90/10; asset-bearing app stages 100/0 so browsers never hit skewed assets.
    expect(splitSpecs).toEqual(
      WORKER_ORDER.map((worker) => ({
        worker,
        percentages: worker === "app" ? [100, 0] : [90, 10],
      })),
    );
    expect(result.smoke.assetProbeChecked).toBe(true);
    expect(result.smoke.assetProbePassed).toBe(true);
    expect(result.smoke.assetProbeSummary.checkedAssets).toBe(2);
    // Confirm the HTML + hashed JS/CSS probes targeted the staged canary app version via override header.
    const assetRequests = fetcher.mock.calls.filter(([url]) =>
      new URL(String(url)).pathname.startsWith("/assets/"),
    );
    expect(assetRequests).toHaveLength(2);
    for (const [, init] of assetRequests) {
      expect(init.headers["Cloudflare-Workers-Version-Overrides"]).toBe(
        `synthetic-app="${NEW_VERSIONS.app}"`,
      );
    }
  });

  it("splits asset-bearing app at 10% and verifies Cloudflare-Workers-Version-Key HTML+asset consistency when edge affinity is verified", async () => {
    const { dir, configPath, previousPath, clientIndexPath } = createScratchFixture({
      appHasAssets: true,
      clientIndexHtml: SAMPLE_CANARY_HTML,
    });
    const splitSpecs = [];
    const runWrangler = vi.fn((args) => {
      const worker = args[args.indexOf("--env") + 1];
      const percentages = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--percentage") percentages.push(Number(args[i + 1]));
      }
      if (percentages.length === 2) splitSpecs.push({ worker, percentages });
      return { status: 0, stdout: "ok", stderr: "" };
    });
    const fetcher = healthyFetcher();

    const result = await executeCanaryRamp({
      cwd: dir,
      configPath,
      workers: WORKER_ORDER,
      versionDir: dir,
      previousVersionsPath: previousPath,
      clientIndexPath,
      canaryPercentage: 10,
      smokeSamples: 4,
      maxErrorRate: 0,
      settleMs: 0,
      releaseSha: RELEASE_SHA,
      environment: validSmokeEnv(),
      verifyVersionAffinity: async () => ({ verified: true, hostnameCount: 1 }),
      runWrangler,
      fetcher,
    });

    expect(result.status).toBe("promoted");
    expect(result.assetAffinity.app).toEqual({
      verified: true,
      reason: "verified",
      effectiveCanaryPercentage: 10,
    });
    expect(splitSpecs).toEqual(WORKER_ORDER.map((worker) => ({ worker, percentages: [90, 10] })));
    expect(result.smoke.affinityProbeChecked).toBe(true);
    expect(result.smoke.affinityProbePassed).toBe(true);
    const affinityAssetCalls = fetcher.mock.calls.filter(
      ([url, init]) =>
        new URL(String(url)).pathname.startsWith("/assets/") &&
        init?.headers?.["Cloudflare-Workers-Version-Key"] === `canary-probe-${RELEASE_SHA}`,
    );
    expect(affinityAssetCalls).toHaveLength(2);
  });

  it("rolls back all workers when a canary hashed asset returns 404 or an HTML SPA fallback", async () => {
    const { dir, configPath, previousPath, clientIndexPath } = createScratchFixture({
      workers: ["processor", "app"],
      previousVersions: {
        processor: PREVIOUS_VERSIONS.processor,
        app: PREVIOUS_VERSIONS.app,
      },
      newVersions: {
        processor: NEW_VERSIONS.processor,
        app: NEW_VERSIONS.app,
      },
      appHasAssets: true,
      clientIndexHtml: SAMPLE_CANARY_HTML,
    });
    const runWrangler = vi.fn(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const skewedAssetFetcher = vi.fn(async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/v1/tls") {
        return new Response(null, {
          status: 405,
          headers: { allow: "POST", "cache-control": "no-store" },
        });
      }
      if (pathname === "/") {
        return new Response(SAMPLE_CANARY_HTML, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/assets/index-new123.js") {
        // Simulate unguarded SPA HTML fallback for missing hashed JS chunk.
        return new Response("<!doctype html><html>old SPA</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(null, { status: 200 });
    });

    await expect(
      executeCanaryRamp({
        cwd: dir,
        configPath,
        workers: ["processor", "app"],
        versionDir: dir,
        previousVersionsPath: previousPath,
        clientIndexPath,
        canaryPercentage: 10,
        smokeSamples: 2,
        maxErrorRate: 0,
        settleMs: 0,
        environment: validSmokeEnv(),
        verifyVersionAffinity: async () => ({ verified: false, reason: "unverified" }),
        runWrangler,
        fetcher: skewedAssetFetcher,
      }),
    ).rejects.toThrow(/dashboard asset probe failed.*rolled back 2 worker/iu);

    // Must roll back app then processor to 100% previous.
    expect(runWrangler).toHaveBeenCalledTimes(4);
    expect(runWrangler.mock.calls[2][0]).toContain("app");
    expect(runWrangler.mock.calls[2][0]).toContain(PREVIOUS_VERSIONS.app);
    expect(runWrangler.mock.calls[3][0]).toContain("processor");
    expect(runWrangler.mock.calls[3][0]).toContain(PREVIOUS_VERSIONS.processor);
  });

  function runPinnedIndexRamp(pinnedIndex) {
    const fixture = createScratchFixture({
      workers: ["app"],
      previousVersions: { app: PREVIOUS_VERSIONS.app },
      newVersions: { app: NEW_VERSIONS.app },
      appHasAssets: true,
      clientIndexHtml: SAMPLE_CANARY_HTML,
    });
    const healthy = healthyFetcher();
    const requests = [];
    const fetcher = async (url, init) => {
      const { pathname } = new URL(String(url));
      const pinned = "Cloudflare-Workers-Version-Overrides" in init.headers;
      if (pathname === "/" && pinned) {
        requests.push("pinned-index");
        return pinnedIndex(requests.filter((entry) => entry === "pinned-index").length);
      }
      if (pathname === "/api/v1/domains" && pinned) requests.push("pinned-sample");
      return healthy(url, init);
    };
    const delay = vi.fn(async () => {});
    const ramp = executeCanaryRamp({
      cwd: fixture.dir,
      configPath: fixture.configPath,
      workers: ["app"],
      versionDir: fixture.dir,
      previousVersionsPath: fixture.previousPath,
      clientIndexPath: fixture.clientIndexPath,
      smokeSamples: 2,
      settleMs: 0,
      environment: validSmokeEnv(),
      verifyVersionAffinity: async () => ({ verified: false, reason: "unverified" }),
      runWrangler: () => ({ status: 0, stdout: "ok", stderr: "" }),
      fetcher,
      delay,
    });
    return { ramp, requests, delay };
  }

  const htmlPage = (body) =>
    new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  const previousPage = () => htmlPage(SAMPLE_CANARY_HTML.replaceAll("new123", "old456"));

  it("waits for the pinned version to reach the edge before sampling it, and reports the tries", async () => {
    const { ramp, requests, delay } = runPinnedIndexRamp((attempt) =>
      attempt <= 2 ? previousPage() : htmlPage(SAMPLE_CANARY_HTML),
    );

    const result = await ramp;

    expect(result.status).toBe("promoted");
    expect(result.smoke.assetProbeSummary).toMatchObject({ reason: "ok", attempts: 3 });
    expect(delay.mock.calls).toEqual([[5_000], [5_000]]);
    expect(requests).toEqual(["pinned-index", "pinned-index", "pinned-index", "pinned-sample"]);
  });

  it("rolls back when the previous page is still served after a minute of retries", async () => {
    const { ramp, delay } = runPinnedIndexRamp(previousPage);

    const error = await ramp.catch((failure) => failure);

    expect(error.message).toMatch(/dashboard asset probe failed \(html-missing-built-assets\)/u);
    expect(error.report.status).toBe("rolled-back");
    expect(error.report.smoke.assetProbeSummary.attempts).toBe(13);
    expect(delay.mock.calls.reduce((total, [ms]) => total + ms, 0)).toBe(60_000);
  });

  it.each([
    ["html-status-500", () => new Response(null, { status: 500 })],
    [
      "html-network-error",
      () => {
        throw new Error("synthetic network error");
      },
    ],
  ])("does not retry %s away", async (reason, failure) => {
    const { ramp, delay } = runPinnedIndexRamp((attempt) =>
      attempt === 1 ? failure() : htmlPage(SAMPLE_CANARY_HTML),
    );

    const error = await ramp.catch((rejection) => rejection);

    expect(error.report.status).toBe("rolled-back");
    expect(error.report.smoke.assetProbeSummary.reason).toBe(reason);
    expect(delay).not.toHaveBeenCalled();
  });

  it("extracts unique hashed asset paths from built HTML", () => {
    expect(extractAssetPaths(SAMPLE_CANARY_HTML)).toEqual([
      "/assets/index-new123.css",
      "/assets/index-new123.js",
    ]);
  });
});
