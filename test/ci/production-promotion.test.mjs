import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import ts from "typescript-compiler-api";
import { afterEach, describe, expect, it } from "vitest";

import { prepareProductionConfigs } from "../../scripts/ci/prepare-production-config.mjs";
import { verifyReleaseAuthority } from "../../scripts/ci/verify-production-authority.mjs";
import { writeProductionSecretFiles } from "../../scripts/ci/write-production-secret-files.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const temporaryPaths = [];
const releasedSha = "0123456789abcdef0123456789abcdef01234567";

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "production-promotion-"));
  temporaryPaths.push(directory);
  return directory;
}

function trackedConfig() {
  const fileName = path.join(repositoryRoot, "wrangler.jsonc");
  return ts.parseConfigFileTextToJson(fileName, readFileSync(fileName, "utf8")).config;
}

function productionFixture() {
  const tracked = trackedConfig();
  const resolved = structuredClone(tracked);
  const secretNames = {};

  const replacePrefix = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) replacePrefix(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      if (typeof nested === "string" && nested.startsWith("sta-trustheader")) {
        value[key] = `prd-trustheader${nested.slice("sta-trustheader".length)}`;
      } else {
        replacePrefix(nested);
      }
    }
  };
  replacePrefix(resolved);
  resolved.env.processor.analytics_engine_datasets.find(
    (dataset) => dataset.binding === "ANALYTICS",
  ).dataset = "prd-trustheader";
  resolved.env.app.analytics_engine_datasets.find(
    (dataset) => dataset.binding === "ANALYTICS",
  ).dataset = "prd-trustheader";
  resolved.env.ingest.vars.TELEMETRY_SERVICE_NAME = "prd-trustheader-ingest";
  resolved.env.processor.vars.TELEMETRY_SERVICE_NAME = "prd-trustheader-processor";

  for (const [workerName, worker] of Object.entries(resolved.env)) {
    const workerNames = {};
    for (const secret of worker.secrets_store_secrets ?? []) {
      secret.secret_name = `PRODUCTION_${secret.secret_name}`;
      workerNames[secret.binding] = secret.secret_name;
    }
    if (Object.keys(workerNames).length > 0) secretNames[workerName] = workerNames;
  }

  const routes = Object.fromEntries(
    ["app", "public", "relay"].map((workerName) => [
      workerName,
      Object.fromEntries(
        resolved.env[workerName].routes.map((route, index) => [index, route.pattern]),
      ),
    ]),
  );

  return {
    protectedConfig: { hostnames: { routes }, identifiers: { secretNames } },
    resolved,
    tracked,
  };
}

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    rmSync(temporaryPath, { force: true, recursive: true });
  }
});

describe("released-SHA production authority", () => {
  function authority(overrides = {}) {
    return {
      checkoutSha: releasedSha,
      eventName: "workflow_run",
      releaseAuthorized: "true",
      releaseSha: releasedSha,
      releaseTargetSha: releasedSha,
      stagingBranch: "main",
      stagingConclusion: "success",
      stagingEvent: "push",
      stagingSha: releasedSha,
      stagingStatus: "completed",
      stagingWorkflow: "CI",
      tagSha: releasedSha,
      ...overrides,
    };
  }

  it("accepts only a terminal successful exact-SHA staging canary and matching release", () => {
    expect(verifyReleaseAuthority(authority())).toEqual({ releasedSha });
  });

  it.each([
    ["releaseAuthorized", "false"],
    ["eventName", "push"],
    ["stagingWorkflow", "Other"],
    ["stagingStatus", "in_progress"],
    ["stagingConclusion", "failure"],
    ["stagingEvent", "workflow_dispatch"],
    ["stagingBranch", "release"],
    ["checkoutSha", "f".repeat(40)],
    ["tagSha", "f".repeat(40)],
    ["releaseTargetSha", "f".repeat(40)],
    ["stagingSha", "f".repeat(40)],
  ])("fails closed when %s does not prove release authority", (field, value) => {
    expect(() => verifyReleaseAuthority(authority({ [field]: value }))).toThrow();
  });

  it("rejects abbreviated and malformed release SHAs", () => {
    expect(() =>
      verifyReleaseAuthority(authority({ releaseSha: releasedSha.slice(0, 12) })),
    ).toThrow("full commit ID");
  });
});

describe("production configuration preparation", () => {
  it("rejects relay exposure or capability convergence", () => {
    for (const mutate of [
      (env) => {
        env.relay.routes = env.app.routes;
      },
      (env) => {
        env.relay_control.routes = env.relay.routes;
      },
      (env) => {
        env.relay_control.send_email = [{ name: "EMAIL" }];
      },
      (env) => {
        env.relay.d1_databases = env.app.d1_databases;
      },
    ]) {
      const fixture = productionFixture();
      mutate(fixture.resolved.env);
      expect(() => prepareProductionConfigs(fixture)).toThrow();
    }
  });

  it.each([
    [
      "a route",
      (env) => {
        env.mcp.routes = [{ pattern: "mcp.example.invalid/*" }];
      },
    ],
    [
      "a singular route",
      (env) => {
        env.mcp.route = "mcp.example.invalid/*";
      },
    ],
    [
      "a custom-domain route",
      (env) => {
        env.mcp.routes = [{ pattern: "mcp.example.invalid", custom_domain: true }];
      },
    ],
    [
      "custom_domains",
      (env) => {
        env.mcp.custom_domains = ["mcp.example.invalid"];
      },
    ],
    [
      "preview URLs enabled",
      (env) => {
        env.mcp.preview_urls = true;
      },
    ],
    [
      "preview URLs omitted",
      (env) => {
        delete env.mcp.preview_urls;
      },
    ],
    [
      "workers_dev disabled",
      (env) => {
        env.mcp.workers_dev = false;
      },
    ],
    [
      "workers_dev omitted",
      (env) => {
        delete env.mcp.workers_dev;
      },
    ],
  ])("rejects MCP Worker configuration with %s", (_label, mutate) => {
    const fixture = productionFixture();
    mutate(fixture.resolved.env);

    expect(() => prepareProductionConfigs(fixture)).toThrow("MCP Worker");
  });

  it("enforces nine Workers while retaining the Workflow as a nested binding", () => {
    const fixture = productionFixture();

    const { bootstrap, production, summary } = prepareProductionConfigs(fixture);

    expect(summary).toEqual({
      distinctSecretNames: 11,
      secretBindingOccurrences: 20,
      workerCount: 9,
    });
    expect(Object.keys(production.env)).toEqual([
      "ingest",
      "processor",
      "app",
      "report_auth_dns",
      "mcp",
      "smtp_probe",
      "public",
      "relay_control",
      "relay",
    ]);
    expect(production.env.app.workflows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "prd-trustheader-pending-changes" }),
      ]),
    );
    expect(production.env.ingest.vars.OUT_OF_SCOPE_MAIL_DISPOSITION).toBe("reject");
    expect(production.env.ingest.secrets.required).not.toContain("OUT_OF_SCOPE_MAIL_FORWARD_TO");
    expect(JSON.stringify(production)).toContain("OTLP_EXPORT_ENDPOINT");
    expect(
      Object.values(production.env)
        .filter((worker) => (worker.secrets_store_secrets ?? []).length > 0)
        .every((worker) =>
          worker.secrets_store_secrets.some(
            (secret) => secret.binding === "OTLP_EXPORT_AUTHORIZATION_STORE",
          ),
        ),
    ).toBe(true);
    for (const worker of Object.values(production.env)) {
      expect(worker.secrets.required).not.toContain("OTLP_EXPORT_AUTHORIZATION");
    }
    expect(production.env.app.secrets.required).toEqual(["ACCESS_ADMIN_IDENTITIES"]);
    expect(production.env.mcp.secrets.required).toEqual(["MCP_AUTH_TOKEN"]);
    expect(production.env.app.routes[0]).not.toEqual(production.env.public.routes[0]);

    for (const worker of Object.values(bootstrap.env)) {
      expect(worker.workers_dev).toBe(false);
      expect(worker.preview_urls).toBe(false);
      expect(worker.routes ?? []).toEqual([]);
      expect(worker.triggers?.crons ?? []).toEqual([]);
    }
  });

  it("rejects app route expansion even when protected and resolved values agree", () => {
    const fixture = productionFixture();
    fixture.protectedConfig.hostnames.routes.app[1] = "alternate-app.example.invalid";
    fixture.resolved.env.app.routes.push({
      pattern: "alternate-app.example.invalid",
      custom_domain: true,
    });

    expect(() => prepareProductionConfigs(fixture)).toThrow(
      "app protected route count must match tracked configuration",
    );
  });

  it("rejects extra, missing, flat and mismatched protected secret maps", () => {
    const fixtures = [
      (() => {
        const fixture = productionFixture();
        fixture.protectedConfig.identifiers.secretNames.extra = {};
        return fixture;
      })(),
      (() => {
        const fixture = productionFixture();
        delete fixture.protectedConfig.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE;
        return fixture;
      })(),
      (() => {
        const fixture = productionFixture();
        fixture.protectedConfig.identifiers.secretNames = {
          ACCESS_POLICY_AUD_STORE: "PRODUCTION_ACCESS_POLICY_AUD",
        };
        return fixture;
      })(),
      (() => {
        const fixture = productionFixture();
        fixture.protectedConfig.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE =
          "PRODUCTION_WRONG_NAME";
        return fixture;
      })(),
    ];

    for (const fixture of fixtures) {
      expect(() => prepareProductionConfigs(fixture)).toThrow();
    }
  });

  it("rejects an unexpected Worker or retired production prefix", () => {
    const extraWorker = productionFixture();
    extraWorker.resolved.env.seventh = {};
    expect(() => prepareProductionConfigs(extraWorker)).toThrow("frozen keys");

    const retiredPrefix = productionFixture();
    retiredPrefix.resolved.env.app.name = "sta-trustheader-production-app";
    expect(() => prepareProductionConfigs(retiredPrefix)).toThrow("production resource prefix");
  });

  it.each([
    [
      "processor Analytics dataset",
      (resolved) =>
        (resolved.env.processor.analytics_engine_datasets.find(
          (dataset) => dataset.binding === "ANALYTICS",
        ).dataset = "dmarc-reporties"),
    ],
    [
      "app Analytics dataset",
      (resolved) =>
        (resolved.env.app.analytics_engine_datasets.find(
          (dataset) => dataset.binding === "ANALYTICS",
        ).dataset = "dmarc-reporties"),
    ],
    [
      "ingest telemetry label",
      (resolved) => (resolved.env.ingest.vars.TELEMETRY_SERVICE_NAME = "dmarc-reporties-ingest"),
    ],
    [
      "processor telemetry label",
      (resolved) =>
        (resolved.env.processor.vars.TELEMETRY_SERVICE_NAME = "dmarc-reporties-processor"),
    ],
  ])("rejects a wrong %s compatibility value", (_label, mutate) => {
    const fixture = productionFixture();
    mutate(fixture.resolved);

    expect(() => prepareProductionConfigs(fixture)).toThrow("compatibility assignment");
  });

  it("fails on a new plain secret rather than inventing a credential source", () => {
    const fixture = productionFixture();
    fixture.resolved.env.public.secrets.required.push("NEW_PRODUCTION_CREDENTIAL");

    expect(() => prepareProductionConfigs(fixture)).toThrow("unassigned plain Worker secret");
  });
});

describe("ephemeral production upload secret files", () => {
  it("writes isolated app and MCP JSON files with mode 0600", async () => {
    const runnerTemp = temporaryDirectory();
    const appOutput = path.join(runnerTemp, "app-secrets.json");
    const mcpOutput = path.join(runnerTemp, "mcp-secrets.json");

    await writeProductionSecretFiles({
      adminIdentities: "admin-one@example.test,admin-two@example.test",
      appOutput,
      mcpAuthToken: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_",
      mcpOutput,
      runnerTemp,
    });

    expect(statSync(appOutput).mode & 0o777).toBe(0o600);
    expect(statSync(mcpOutput).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(appOutput, "utf8"))).toEqual({
      ACCESS_ADMIN_IDENTITIES: "admin-one@example.test,admin-two@example.test",
    });
    expect(JSON.parse(readFileSync(mcpOutput, "utf8"))).toEqual({
      MCP_AUTH_TOKEN: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_",
    });
  });

  it("rejects weak, missing, merged or non-ephemeral secret-file inputs", async () => {
    const runnerTemp = temporaryDirectory();
    const valid = {
      adminIdentities: "admin-one@example.test,admin-two@example.test",
      appOutput: path.join(runnerTemp, "app-secrets.json"),
      mcpAuthToken: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_",
      mcpOutput: path.join(runnerTemp, "mcp-secrets.json"),
      runnerTemp,
    };

    await expect(
      writeProductionSecretFiles({ ...valid, adminIdentities: "admin-one@example.test" }),
    ).rejects.toThrow("exactly two");
    await expect(
      writeProductionSecretFiles({ ...valid, mcpAuthToken: "too-short" }),
    ).rejects.toThrow("high-entropy");
    await expect(
      writeProductionSecretFiles({ ...valid, mcpOutput: valid.appOutput }),
    ).rejects.toThrow("separate");
    await expect(
      writeProductionSecretFiles({ ...valid, appOutput: path.join(repositoryRoot, "app.json") }),
    ).rejects.toThrow("RUNNER_TEMP");
  });
});
