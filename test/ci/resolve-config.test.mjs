/* global process */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const resolverScript = path.join(repositoryRoot, "scripts/ci/resolve-config.mjs");
const temporaryPaths = [];
const resolvedValues = {
  D1_DATABASE_ID: "12345678-1234-4234-8234-123456789abc",
  KV_NAMESPACE_ID: "0123456789abcdef0123456789abcdef",
};

function temporaryDirectory(prefix) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryPaths.push(directory);
  return directory;
}

function runResolver(input, output, environment = resolvedValues) {
  try {
    return {
      output: execFileSync(
        process.execPath,
        [resolverScript, "--input", input, "--output", output],
        {
          cwd: repositoryRoot,
          encoding: "utf8",
          env: { ...process.env, ...environment },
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

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    rmSync(temporaryPath, { force: true, recursive: true });
  }
});

describe("deployment configuration resolver", () => {
  it("fails closed when a required protected-environment value is absent", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, path.join(outputRoot, "wrangler.json"), {
      ...resolvedValues,
      KV_NAMESPACE_ID: "",
    });

    expect(result.status).toBe(1);
    expect(result.error).toContain("KV_NAMESPACE_ID");
    expect(result.error).not.toContain(resolvedValues.D1_DATABASE_ID);
  });

  it("rejects an output path inside the tracked configuration directory", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const output = path.join(inputRoot, "resolved.json");

    const result = runResolver(input, output);

    expect(result.status).toBe(1);
    expect(result.error).toContain("ephemeral path outside the repository");
    expect(existsSync(output)).toBe(false);
  });

  it("keeps relative client assets rooted in the tracked configuration directory", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output);
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(resolved.env.app.assets.directory).toBe(path.join(inputRoot, "dist/client"));
  });

  it("preserves an absolute client asset directory", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    const absoluteAssets = path.join(inputRoot, "prebuilt/client");
    const trackedConfig = readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8");
    writeFileSync(
      input,
      trackedConfig.replace(
        '"directory": "./dist/client"',
        `"directory": ${JSON.stringify(absoluteAssets)}`,
      ),
    );

    const result = runResolver(input, output);
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(resolved.env.app.assets.directory).toBe(absoluteAssets);
  });

  it("does not turn protected Access identifiers into deploy-time vars", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output, {
      ...resolvedValues,
      ACCESS_TEAM_DOMAIN: "https://access.example.com",
      ACCESS_POLICY_AUD: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-",
    });
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(resolved.env.app.vars).not.toHaveProperty("ACCESS_TEAM_DOMAIN");
    expect(resolved.env.app.vars).not.toHaveProperty("ACCESS_POLICY_AUD");
  });

  it("derives a bounded DNS proof allowlist from labels and the tracked reporting domain", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output, {
      ...resolvedValues,
      DNS_PROOF_LABELS: "wave30-fixture,wave30-dep",
    });
    const resolved = JSON.parse(readFileSync(output, "utf8"));
    const reportingDomain = resolved["env"].report_auth_dns["vars"].REPORTING_DOMAIN;

    expect(result.status).toBe(0);
    expect(resolved["env"].report_auth_dns["vars"].DNS_PROOF_ALLOWLIST).toBe(
      ["wave30-fixture", "wave30-dep"].map((label) => [label, reportingDomain].join(".")).join(","),
    );
  });

  it.each(["Fixture", "-fixture", "fixture_1", "fixture,,dependency"])(
    "rejects an invalid DNS proof label list: %s",
    (labels) => {
      const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
      const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
      const input = path.join(inputRoot, "wrangler.jsonc");
      const output = path.join(outputRoot, "wrangler.resolved.json");
      copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

      const result = runResolver(input, output, {
        ...resolvedValues,
        DNS_PROOF_LABELS: labels,
      });

      expect(result.status).toBe(1);
      expect(result.error).toContain("DNS_PROOF_LABELS");
      expect(existsSync(output)).toBe(false);
    },
  );

  it("writes a resolved config outside the repository without printing values", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output);
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result).toMatchObject({ error: "", output: "", status: 0 });
    expect(resolved.env.processor.d1_databases[0].database_id).toBe(resolvedValues.D1_DATABASE_ID);
    expect(resolved.env.app.d1_databases[0].database_id).toBe(resolvedValues.D1_DATABASE_ID);
    expect(resolved.env.processor.kv_namespaces[0].id).toBe(resolvedValues.KV_NAMESPACE_ID);
    expect(resolved.env.app.kv_namespaces[0].id).toBe(resolvedValues.KV_NAMESPACE_ID);
    expect(resolved.env.ingest.main).toBe(path.join(inputRoot, "src/workers/ingest.ts"));
    expect(resolved.env.processor.d1_databases[0].migrations_dir).toBe(
      path.join(inputRoot, "migrations"),
    );
  });
});
