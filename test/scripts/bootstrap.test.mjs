import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseJsonc } from "../../scripts/shared/jsonc.mjs";
import { runBootstrap } from "../../scripts/bootstrap/bootstrap.mjs";

const D1_ID = "11111111-1111-4111-8111-111111111111";
const KV_ID = "22222222222222222222222222222222";

function trackedConfig() {
  const shared = {
    observability: {
      logs: { enabled: true, destinations: ["account-specific"], persist: true },
    },
    secrets_store_secrets: [
      { binding: "ACCOUNT_SECRET", store_id: "private-store", secret_name: "ACCOUNT_SECRET" },
    ],
  };
  return {
    env: {
      ingest: {
        ...shared,
        name: "tracked-ingest",
        main: "src/workers/ingest.ts",
        ratelimits: [{ name: "INGEST_RATE_LIMITER", namespace_id: "old-ingest" }],
        r2_buckets: [{ binding: "ARCHIVE", bucket_name: "tracked-archive" }],
        queues: { producers: [{ binding: "INGEST_QUEUE", queue: "tracked-ingest" }] },
        vars: {
          REPORTING_DOMAIN: "tracked.example",
          OUT_OF_SCOPE_MAIL_DISPOSITION: "forward",
        },
      },
      processor: {
        ...shared,
        name: "tracked-processor",
        main: "src/workers/processor.ts",
        d1_databases: [{ binding: "DB", database_name: "tracked-db", database_id: D1_ID }],
        r2_buckets: [
          { binding: "ARCHIVE", bucket_name: "tracked-archive" },
          { binding: "REFERENCE_DATA", bucket_name: "tracked-reference" },
        ],
        kv_namespaces: [{ binding: "CACHE" }],
        queues: {
          producers: [
            { binding: "INGEST_QUEUE", queue: "tracked-ingest" },
            { binding: "INGEST_DLQ", queue: "tracked-dlq" },
          ],
          consumers: [
            { queue: "tracked-ingest", dead_letter_queue: "tracked-dlq" },
            { queue: "tracked-dlq" },
          ],
        },
        send_email: [{ name: "EMAIL", allowed_destination_addresses: ["private@example.test"] }],
        vars: { REPORTING_DOMAIN: "tracked.example", APPLICATION_BASE_URL: "https://old.example" },
      },
      report_auth_dns: {
        ...shared,
        name: "tracked-report-auth",
        main: "src/workers/report-auth.ts",
        d1_databases: [{ binding: "DB", database_name: "tracked-db", database_id: D1_ID }],
      },
      app: {
        ...shared,
        name: "tracked-app",
        main: "src/workers/app.ts",
        routes: [{ pattern: "old.example", custom_domain: true }],
        d1_databases: [{ binding: "DB", database_name: "tracked-db", database_id: D1_ID }],
        r2_buckets: [
          { binding: "ARCHIVE", bucket_name: "tracked-archive" },
          { binding: "REFERENCE_DATA", bucket_name: "tracked-reference" },
        ],
        kv_namespaces: [{ binding: "CACHE" }],
        durable_objects: {
          bindings: [
            {
              name: "TENANT_COORDINATOR",
              class_name: "TenantCoordinator",
              script_name: "tracked-processor",
            },
          ],
        },
        services: [{ binding: "REPORT_AUTH_DNS", service: "tracked-report-auth" }],
        vars: { REPORTING_DOMAIN: "tracked.example", APPLICATION_BASE_URL: "https://old.example" },
      },
      smtp_probe: {
        ...shared,
        name: "tracked-smtp-probe",
        main: "src/workers/smtp-probe.ts",
        d1_databases: [{ binding: "DB", database_name: "tracked-db", database_id: D1_ID }],
        durable_objects: {
          bindings: [{ name: "SMTP_PROBE_CONTAINER", class_name: "SmtpProbeContainer" }],
        },
        containers: [
          {
            class_name: "SmtpProbeContainer",
            image: "container/smtp-probe/Dockerfile",
            instance_type: "lite",
            max_instances: 1,
          },
        ],
      },
      public: {
        ...shared,
        name: "tracked-public",
        main: "src/workers/public.ts",
        ratelimits: [{ name: "TLSRPT_RATE_LIMITER", namespace_id: "old-public" }],
        routes: [{ pattern: "public.old.example", custom_domain: true }],
        d1_databases: [{ binding: "DB", database_name: "tracked-db", database_id: D1_ID }],
        r2_buckets: [{ binding: "ARCHIVE", bucket_name: "tracked-archive" }],
        queues: { producers: [{ binding: "INGEST_QUEUE", queue: "tracked-ingest" }] },
        vars: { REPORTING_DOMAIN: "tracked.example" },
      },
    },
  };
}

function fakeCloud({ failOnceOn } = {}) {
  const calls = [];
  const secretFiles = [];
  const state = {
    d1: new Map(),
    kv: new Map(),
    r2: new Set(),
    queues: new Set(),
    failed: false,
  };
  const runCommand = async (command, args) => {
    calls.push([command, ...args]);
    const secretsIndex = args.indexOf("--secrets-file");
    if (secretsIndex !== -1) {
      const fileName = args[secretsIndex + 1];
      secretFiles.push({
        content: await readFile(fileName, "utf8"),
        fileName,
        mode: (await stat(fileName)).mode & 0o777,
      });
    }
    const key = args.join(" ");
    if (failOnceOn && !state.failed && key.includes(failOnceOn)) {
      state.failed = true;
      throw new Error(`injected failure: ${failOnceOn}`);
    }
    if (command === "npm") return { stdout: "gate ok\n" };
    if (args[0] === "d1" && args[1] === "list") {
      return {
        stdout: JSON.stringify(
          [...state.d1].map(([name, uuid]) => ({ name, uuid, jurisdiction: "eu" })),
        ),
      };
    }
    if (args[0] === "d1" && args[1] === "create") {
      state.d1.set(args[2], D1_ID);
      return { stdout: "created\n" };
    }
    if (args[0] === "kv" && args[1] === "namespace" && args[2] === "list") {
      return {
        stdout: JSON.stringify([...state.kv].map(([title, id]) => ({ title, id }))),
      };
    }
    if (args[0] === "kv" && args[1] === "namespace" && args[2] === "create") {
      state.kv.set(args[3], KV_ID);
      return { stdout: JSON.stringify({ title: args[3], id: KV_ID }) };
    }
    if (args[0] === "r2" && args[1] === "bucket" && args[2] === "list") {
      return { stdout: [...state.r2].join("\n") };
    }
    if (args[0] === "r2" && args[1] === "bucket" && args[2] === "create") {
      state.r2.add(args[3]);
      return { stdout: "created\n" };
    }
    if (args[0] === "queues" && args[1] === "info") {
      if (state.queues.has(args[2])) return { stdout: `Queue Name: ${args[2]}\n` };
      throw new Error(`Queue "${args[2]}" does not exist`);
    }
    if (args[0] === "queues" && args[1] === "create") {
      state.queues.add(args[2]);
      return { stdout: "created\n" };
    }
    return { stdout: "ok\n" };
  };
  return { calls, runCommand, secretFiles, state };
}

async function fixture(config = trackedConfig()) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "TrustHeader-Bootstrap-Test-"));
  const configPath = path.join(directory, "wrangler.jsonc");
  const administratorSourcePath = path.join(directory, "administrator-identities");
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(administratorSourcePath, "configured-admin@example.test\n", { mode: 0o600 });
  await chmod(administratorSourcePath, 0o600);
  return { administratorSourcePath, configPath, directory };
}

function argumentsFor(configPath, outputPath, administratorSourcePath) {
  return [
    "--config",
    configPath,
    "--output",
    outputPath,
    "--prefix",
    "scratch-instance",
    "--reporting-domain",
    "reports.example.test",
    "--application-host",
    "app.example.test",
    "--admin-identities-file",
    administratorSourcePath,
    "--public-host",
    "public.example.test",
    "--jurisdiction",
    "eu",
  ];
}

describe("self-host bootstrap", () => {
  it("creates the resources, resolves a scrubbed config, migrates, deploys, and prints manual steps", async () => {
    const { administratorSourcePath, configPath, directory } = await fixture();
    const outputPath = path.join(directory, "resolved.json");
    const cloud = fakeCloud();
    const output = [];

    await runBootstrap(argumentsFor(configPath, outputPath, administratorSourcePath), {
      runCommand: cloud.runCommand,
      write: (line) => output.push(line),
    });

    const resolved = JSON.parse(await readFile(outputPath, "utf8"));
    expect(resolved.env.processor.d1_databases[0]).toMatchObject({
      database_name: "scratch-instance",
      database_id: D1_ID,
    });
    expect(resolved.env.processor.kv_namespaces[0]).toMatchObject({
      id: KV_ID,
    });
    expect(resolved.env.processor.r2_buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ bucket_name: "scratch-instance-archive", jurisdiction: "eu" }),
        expect.objectContaining({
          bucket_name: "scratch-instance-reference-data",
          jurisdiction: "eu",
        }),
      ]),
    );
    expect(resolved.env.app.routes).toBeUndefined();
    expect(resolved.env.public.routes).toBeUndefined();
    expect(resolved.env.app.services[0].service).toBe("scratch-instance-report-authorization-dns");
    expect(resolved.env.app.durable_objects.bindings[0].script_name).toBe(
      "scratch-instance-processor",
    );
    expect(resolved.env.ingest.ratelimits[0].namespace_id).not.toBe(
      resolved.env.public.ratelimits[0].namespace_id,
    );
    for (const environment of Object.values(resolved.env)) {
      expect(environment.secrets_store_secrets).toBeUndefined();
      expect(environment.send_email).toBeUndefined();
      expect(environment.observability?.logs?.destinations).toBeUndefined();
    }
    const joined = output.join("\n");
    expect(joined).toContain("Manual steps still required");
    expect(joined).toContain("Access policy");
    expect(joined).toContain("Email Routing");
    expect(joined).toContain("DNS/custom hostnames");
    expect(joined).toContain("storage-layer only");
    expect(cloud.calls.flat()).toContain(configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(trackedConfig());
    expect(JSON.stringify(resolved)).not.toContain("configured-admin@example.test");
    expect(cloud.secretFiles).toEqual([
      expect.objectContaining({
        content: '{"ACCESS_ADMIN_IDENTITIES":"configured-admin@example.test"}\n',
        mode: 0o600,
      }),
    ]);
    await expect(stat(cloud.secretFiles[0].fileName)).rejects.toThrow();

    const deployOrder = cloud.calls
      .filter((call) => call.includes("deploy") && !call.includes("--dry-run"))
      .map((call) => call[call.indexOf("--env") + 1]);
    expect(deployOrder).toEqual([
      "smtp_probe",
      "processor",
      "ingest",
      "report_auth_dns",
      "app",
      "public",
    ]);
    const secretDeploys = cloud.calls.filter((call) => call.includes("--secrets-file"));
    expect(secretDeploys).toHaveLength(1);
    expect(secretDeploys[0][secretDeploys[0].indexOf("--env") + 1]).toBe("app");
  });

  it("rejects an unsafe administrator source before it creates remote resources", async () => {
    const { administratorSourcePath, configPath, directory } = await fixture();
    await chmod(administratorSourcePath, 0o644);
    const cloud = fakeCloud();

    await expect(
      runBootstrap(
        argumentsFor(configPath, path.join(directory, "resolved.json"), administratorSourcePath),
        {
          runCommand: cloud.runCommand,
          write: () => {},
        },
      ),
    ).rejects.toThrow("mode-0600");

    expect(cloud.calls).toEqual([]);
  });

  it("removes the generated app secrets file when the app deployment fails", async () => {
    const { administratorSourcePath, configPath, directory } = await fixture();
    const cloud = fakeCloud({ failOnceOn: "--secrets-file" });

    await expect(
      runBootstrap(
        argumentsFor(configPath, path.join(directory, "resolved.json"), administratorSourcePath),
        {
          runCommand: cloud.runCommand,
          write: () => {},
        },
      ),
    ).rejects.toThrow("injected failure");

    expect(cloud.secretFiles).toHaveLength(1);
    await expect(stat(cloud.secretFiles[0].fileName)).rejects.toThrow();
  });

  it("is idempotent on re-run and resumes after a mid-run failure", async () => {
    const { administratorSourcePath, configPath, directory } = await fixture();
    const cloud = fakeCloud({ failOnceOn: "queues create scratch-instance-ingest-dlq" });

    await expect(
      runBootstrap(
        argumentsFor(configPath, path.join(directory, "first.json"), administratorSourcePath),
        {
          runCommand: cloud.runCommand,
          write: () => {},
        },
      ),
    ).rejects.toThrow("injected failure");

    await runBootstrap(
      argumentsFor(configPath, path.join(directory, "second.json"), administratorSourcePath),
      {
        runCommand: cloud.runCommand,
        write: () => {},
      },
    );
    await runBootstrap(
      argumentsFor(configPath, path.join(directory, "third.json"), administratorSourcePath),
      {
        runCommand: cloud.runCommand,
        write: () => {},
      },
    );

    expect([...cloud.state.d1]).toEqual([["scratch-instance", D1_ID]]);
    expect([...cloud.state.kv]).toEqual([["scratch-instance-cache", KV_ID]]);
    expect([...cloud.state.r2].sort()).toEqual([
      "scratch-instance-archive",
      "scratch-instance-reference-data",
    ]);
    expect([...cloud.state.queues].sort()).toEqual([
      "scratch-instance-ingest",
      "scratch-instance-ingest-dlq",
    ]);
    expect(
      cloud.calls.filter((call) => call.slice(0, 3).join(" ") === "wrangler d1 create"),
    ).toHaveLength(1);
    expect(
      cloud.calls.filter((call) => call.slice(0, 4).join(" ") === "wrangler kv namespace create"),
    ).toHaveLength(1);
  });

  it("preserves a prebuilt Container registry image URI", async () => {
    const config = trackedConfig();
    config.env.smtp_probe.containers[0].image = "registry.cloudflare.com/example/probe:current";
    const { administratorSourcePath, configPath, directory } = await fixture(config);
    const outputPath = path.join(directory, "resolved.json");

    await runBootstrap(argumentsFor(configPath, outputPath, administratorSourcePath), {
      runCommand: fakeCloud().runCommand,
      write: () => {},
    });

    const resolved = JSON.parse(await readFile(outputPath, "utf8"));
    expect(resolved.env.smtp_probe.containers[0].image).toBe(
      "registry.cloudflare.com/example/probe:current",
    );
  });
});

it.each([false, true])(
  "defers the processor detector until its own app exists (app failure %s)",
  async (failApp) => {
    const config = parseJsonc(await readFile("wrangler.jsonc", "utf8"));
    const { administratorSourcePath, configPath, directory } = await fixture(config);
    const outputPath = path.join(directory, "resolved.json");
    const cloud = fakeCloud();
    const deploys = [];
    const install = runBootstrap(argumentsFor(configPath, outputPath, administratorSourcePath), {
      write: () => {},
      async runCommand(command, args) {
        if (args[0] === "deploy" && !args.includes("--dry-run")) {
          const worker = args[args.indexOf("--env") + 1];
          const file = args[args.indexOf("--config") + 1];
          const { env } = JSON.parse(await readFile(file, "utf8"));
          deploys.push({
            worker,
            file,
            mode: (await stat(file)).mode & 0o777,
            settings: env[worker],
          });
          if (worker === "app" && failApp) throw new Error("app unavailable");
        }
        return cloud.runCommand(command, args);
      },
    });
    if (failApp) await expect(install).rejects.toThrow("app unavailable");
    else await install;
    const { env } = JSON.parse(await readFile(outputPath, "utf8"));
    const detector = {
      binding: "PENDING_CHANGE_DETECTOR",
      service: "scratch-instance-app",
      entrypoint: "PendingChangeDetector",
    };
    expect(env.processor.services).toContainEqual(detector);
    expect(env.app.durable_objects.bindings).toContainEqual(
      expect.objectContaining({ name: "TENANT_COORDINATOR", script_name: env.processor.name }),
    );
    const processors = deploys.filter((d) => d.worker === "processor");
    expect(processors).toHaveLength(failApp ? 1 : 2);
    expect(deploys.indexOf(processors[0])).toBeLessThan(
      deploys.findIndex((d) => d.worker === "app"),
    );
    const staged = structuredClone(env.processor);
    staged.services = staged.services.filter((s) => s.binding !== "PENDING_CHANGE_DETECTOR");
    if (!staged.services.length) delete staged.services;
    expect(processors[0].settings).toEqual(staged);
    expect(processors[0].mode).toBe(0o600);
    await expect(stat(processors[0].file)).rejects.toThrow();
    if (!failApp) {
      expect(deploys.indexOf(processors[1])).toBeGreaterThan(
        deploys.findIndex((d) => d.worker === "app"),
      );
      expect(processors[1].file).toBe(outputPath);
      expect(processors[1].settings).toEqual(env.processor);
    }
  },
);
