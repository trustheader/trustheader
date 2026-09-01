import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import ts from "typescript";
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

function replacePrefix(value, from, to) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      if (typeof item === "string" && item.startsWith(from)) {
        value[index] = `${to}${item.slice(from.length)}`;
      } else {
        replacePrefix(item, from, to);
      }
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested === "string" && nested.startsWith(from)) {
      value[key] = `${to}${nested.slice(from.length)}`;
    } else {
      replacePrefix(nested, from, to);
    }
  }
}

function productionFixture() {
  const tracked = trackedConfig();
  replacePrefix(tracked, "dmarc-reporties", "sta-trustheader");
  const resolved = structuredClone(tracked);
  const secretNames = {};

  replacePrefix(resolved, "sta-trustheader", "prd-trustheader");

  for (const [workerName, worker] of Object.entries(resolved.env)) {
    const workerNames = {};
    for (const secret of worker.secrets_store_secrets ?? []) {
      secret.secret_name = `PRODUCTION_${secret.secret_name}`;
      workerNames[secret.binding] = secret.secret_name;
    }
    if (Object.keys(workerNames).length > 0) secretNames[workerName] = workerNames;
  }

  return {
    protectedConfig: { identifiers: { secretNames } },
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
  it("renames direct string array elements as well as nested resource fields", () => {
    const value = {
      direct: ["sta-trustheader-a", "unrelated"],
      nested: [{ name: "sta-trustheader-b" }],
    };

    replacePrefix(value, "sta-trustheader", "prd-trustheader");

    expect(value).toEqual({
      direct: ["prd-trustheader-a", "unrelated"],
      nested: [{ name: "prd-trustheader-b" }],
    });
  });

  it("enforces six Workers while retaining the Workflow as a nested binding", () => {
    const fixture = productionFixture();

    const { bootstrap, production, summary } = prepareProductionConfigs(fixture);

    expect(summary).toEqual({
      distinctSecretNames: 8,
      secretBindingOccurrences: 11,
      workerCount: 6,
    });
    expect(Object.keys(production.env)).toEqual([
      "ingest",
      "processor",
      "app",
      "report_auth_dns",
      "mcp",
      "public",
    ]);
    expect(production.env.app.workflows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "prd-trustheader-pending-changes" }),
      ]),
    );
    expect(production.env.ingest.vars.OUT_OF_SCOPE_MAIL_DISPOSITION).toBe("reject");
    expect(production.env.ingest.secrets.required).not.toContain("OUT_OF_SCOPE_MAIL_FORWARD_TO");
    expect(JSON.stringify(production)).not.toContain("OTLP_EXPORT_ENDPOINT");
    expect(JSON.stringify(production)).not.toContain("OTLP_EXPORT_AUTHORIZATION");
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
    retiredPrefix.resolved.env.app.name = "dmarc-reporties-production-app";
    expect(() => prepareProductionConfigs(retiredPrefix)).toThrow("production resource prefix");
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
