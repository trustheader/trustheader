/* global process */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import ts from "typescript-compiler-api";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const resolverScript = path.join(repositoryRoot, "scripts/ci/resolve-config.mjs");
const temporaryPaths = [];
const resolvedValues = {
  D1_DATABASE_ID: "12345678-1234-4234-8234-123456789abc",
  KV_NAMESPACE_ID: "0123456789abcdef0123456789abcdef",
};
const productionValues = {
  identifiers: {
    d1DatabaseId: "abcdef12-1234-4234-8234-123456789abc",
    kvNamespaceId: "abcdefabcdefabcdefabcdefabcdefab",
    rateLimitNamespaceIds: {
      "ingest.INGEST_RATE_LIMITER": "rate-limit-ingest",
      "public.TLSRPT_RATE_LIMITER": "rate-limit-public",
    },
    secretStoreIds: {
      "ingest.TELEMETRY_SUBJECT_KEY_SECRET_STORE": "store-ingest-telemetry",
      "processor.TELEMETRY_SUBJECT_KEY_SECRET_STORE": "store-processor-telemetry",
      "processor.WEBHOOK_SIGNING_SECRET_STORE": "store-processor-webhook",
      "processor.ALERT_CHANNEL_APPROVED_HOSTS_STORE": "store-processor-hosts",
      "processor.BLOCKLIST_DQS_KEY_STORE": "store-processor-blocklist",
      "processor.SMTP_PROBE_SIGNING_IDENTITIES_STORE": "store-smtp-probe-identities",
      "app.ACCESS_TEAM_DOMAIN_STORE": "store-app-access-domain",
      "app.ACCESS_POLICY_AUD_STORE": "store-app-access-aud",
      "app.WEBHOOK_SIGNING_SECRET_STORE": "store-app-webhook",
      "app.ALERT_CHANNEL_APPROVED_HOSTS_STORE": "store-app-hosts",
      "report_auth_dns.REPORT_AUTH_DNS_TOKEN_STORE": "store-dns-token",
      "report_auth_dns.REPORT_AUTH_ZONE_ID_STORE": "store-dns-zone",
      "ingest.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "processor.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "app.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "report_auth_dns.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "mcp.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "public.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
      "smtp_probe.SMTP_PROBE_VERIFYING_IDENTITIES_STORE": "store-smtp-probe-identities",
      "smtp_probe.OTLP_EXPORT_AUTHORIZATION_STORE": "store-otlp",
    },
    secretNames: {
      ingest: {
        TELEMETRY_SUBJECT_KEY_SECRET_STORE: "PRODUCTION_TELEMETRY_SUBJECT_KEY_SECRET",
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      processor: {
        TELEMETRY_SUBJECT_KEY_SECRET_STORE: "PRODUCTION_TELEMETRY_SUBJECT_KEY_SECRET",
        WEBHOOK_SIGNING_SECRET_STORE: "PRODUCTION_WEBHOOK_SIGNING_SECRET",
        ALERT_CHANNEL_APPROVED_HOSTS_STORE: "PRODUCTION_ALERT_CHANNEL_APPROVED_HOSTS",
        BLOCKLIST_DQS_KEY_STORE: "PRODUCTION_BLOCKLIST_DQS_KEY",
        SMTP_PROBE_SIGNING_IDENTITIES_STORE: "PRODUCTION_SMTP_PROBE_SIGNING_IDENTITIES",
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      app: {
        ACCESS_TEAM_DOMAIN_STORE: "PRODUCTION_ACCESS_TEAM_DOMAIN",
        ACCESS_POLICY_AUD_STORE: "PRODUCTION_ACCESS_POLICY_AUD",
        WEBHOOK_SIGNING_SECRET_STORE: "PRODUCTION_WEBHOOK_SIGNING_SECRET",
        ALERT_CHANNEL_APPROVED_HOSTS_STORE: "PRODUCTION_ALERT_CHANNEL_APPROVED_HOSTS",
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      report_auth_dns: {
        REPORT_AUTH_DNS_TOKEN_STORE: "PRODUCTION_REPORT_AUTH_DNS_TOKEN",
        REPORT_AUTH_ZONE_ID_STORE: "PRODUCTION_REPORT_AUTH_ZONE_ID",
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      mcp: {
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      public: {
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
      smtp_probe: {
        SMTP_PROBE_VERIFYING_IDENTITIES_STORE: "PRODUCTION_SMTP_PROBE_VERIFYING_IDENTITIES",
        OTLP_EXPORT_AUTHORIZATION_STORE: "PRODUCTION_OTLP_EXPORT_AUTHORIZATION",
      },
    },
  },
  hostnames: {
    routes: {
      app: { 0: "app.example.test" },
      public: { 0: "public.example.test" },
      relay: { 0: "relay.example.test" },
    },
    vars: {
      relay: { RELAY_FROM_ADDRESS: "relay@sending.example.test" },
      ingest: {
        REPORTING_DOMAIN: "reports.example.test",
        NOTIFICATION_FROM_ADDRESS: "alerts@example.test",
      },
      processor: {
        REPORTING_DOMAIN: "reports.example.test",
        NOTIFICATION_FROM_ADDRESS: "alerts@example.test",
        APPLICATION_BASE_URL: "https://app.example.test",
      },
      app: {
        REPORTING_DOMAIN: "reports.example.test",
        NOTIFICATION_FROM_ADDRESS: "alerts@example.test",
        APPLICATION_BASE_URL: "https://app.example.test",
        PUBLIC_HOSTED_ASSET_ORIGIN: "https://public.example.test",
      },
      report_auth_dns: { REPORTING_DOMAIN: "reports.example.test" },
      public: {
        REPORTING_DOMAIN: "reports.example.test",
        NOTIFICATION_FROM_ADDRESS: "alerts@example.test",
        PUBLIC_HOSTED_ASSET_ORIGIN: "https://public.example.test",
      },
    },
  },
};

function temporaryDirectory(prefix) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryPaths.push(directory);
  return directory;
}

function runResolver(
  input,
  output,
  environment = resolvedValues,
  deploymentEnvironment = "staging",
) {
  try {
    return {
      output: execFileSync(
        process.execPath,
        [
          resolverScript,
          "--input",
          input,
          "--output",
          output,
          "--deployment-environment",
          deploymentEnvironment,
        ],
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

function namedResourceAndHostFields(config) {
  const fields = [];
  const resourceKeys = new Set([
    "name",
    "bucket_name",
    "database_name",
    "queue",
    "dataset",
    "service",
    "script_name",
    "pattern",
    "REPORTING_DOMAIN",
    "NOTIFICATION_FROM_ADDRESS",
    "APPLICATION_BASE_URL",
    "PUBLIC_HOSTED_ASSET_ORIGIN",
  ]);
  for (const [workerName, worker] of Object.entries(config.env)) {
    const walk = (value, key = "") => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const [nestedKey, nestedValue] of Object.entries(value)) walk(nestedValue, nestedKey);
        return;
      }
      if (resourceKeys.has(key)) fields.push([workerName, key, value]);
    };
    walk(worker);
  }
  return fields;
}

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    rmSync(temporaryPath, { force: true, recursive: true });
  }
});

describe("deployment configuration resolver", () => {
  it("refuses to resolve without an explicit deployment environment", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = (() => {
      try {
        execFileSync(
          process.execPath,
          [resolverScript, "--input", input, "--output", path.join(outputRoot, "resolved.json")],
          {
            cwd: repositoryRoot,
            encoding: "utf8",
            env: { ...process.env, ...resolvedValues },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        return { error: "", status: 0 };
      } catch (error) {
        return { error: error.stderr, status: error.status };
      }
    })();

    expect(result.status).toBe(1);
    expect(result.error).toContain("deployment-environment");
  });

  it("refuses an unknown deployment environment", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(
      input,
      path.join(outputRoot, "resolved.json"),
      resolvedValues,
      "unknown",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("unknown deployment environment");
  });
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
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(resolved.env.ingest.main).toBe(path.join(inputRoot, "src/workers/ingest.ts"));
    expect(resolved.env.smtp_probe.containers[0].image).toBe(
      path.join(inputRoot, "container/smtp-probe/Dockerfile"),
    );
    expect(resolved.env.processor.d1_databases[0].migrations_dir).toBe(
      path.join(inputRoot, "migrations"),
    );
  });

  it("preserves a prebuilt Container registry image URI", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    const tracked = ts.parseConfigFileTextToJson(
      "wrangler.jsonc",
      readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
    ).config;
    tracked.env.smtp_probe.containers[0].image = "registry.cloudflare.com/example/probe:current";
    writeFileSync(input, JSON.stringify(tracked));

    const result = runResolver(input, output);
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(resolved.env.smtp_probe.containers[0].image).toBe(
      "registry.cloudflare.com/example/probe:current",
    );
  });

  it("keeps every staging resource name and hostname byte-identical", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output);
    const tracked = ts.parseConfigFileTextToJson(input, readFileSync(input, "utf8")).config;
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(tracked.env.app.name).toBe("sta-trustheader-app");
    expect(tracked.env.public.name).toBe("sta-trustheader-public");
    expect(namedResourceAndHostFields(resolved)).toEqual(namedResourceAndHostFields(tracked));
    expect(resolved.env.ingest.secrets_store_secrets[0].secret_name).toBe(
      "TELEMETRY_SUBJECT_KEY_SECRET",
    );
    for (const workerName of [
      "ingest",
      "processor",
      "app",
      "report_auth_dns",
      "mcp",
      "public",
      "smtp_probe",
    ]) {
      expect(resolved.env[workerName].vars.DEPLOYMENT_ENVIRONMENT_NAME).toBe("test");
    }
    expect(resolved.env.relay.vars?.DEPLOYMENT_ENVIRONMENT_NAME).toBeUndefined();
  });

  it("forces native traces off for in-code exporters even if the tracked file enables them", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "staging.json");
    const tracked = ts.parseConfigFileTextToJson(
      path.join(repositoryRoot, "wrangler.jsonc"),
      readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
    ).config;
    for (const worker of Object.values(tracked.env)) worker.observability.traces.enabled = true;
    writeFileSync(input, JSON.stringify(tracked));

    const result = runResolver(input, output);
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    for (const [workerName, worker] of Object.entries(resolved.env)) {
      expect(worker.observability.logs.enabled, `${workerName} logs`).toBe(true);
      expect(worker.observability.traces.enabled, `${workerName} traces`).toBe(
        ["relay", "relay_control"].includes(workerName),
      );
    }
    expect(resolved.compatibility_flags).toEqual(["nodejs_als"]);
  });

  it("applies only the frozen staging Store overlay and preserves compatibility fields", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "staging.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(input, output);
    const tracked = ts.parseConfigFileTextToJson(input, readFileSync(input, "utf8")).config;
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result.status).toBe(0);
    expect(resolved.env.ingest.vars.TELEMETRY_SERVICE_NAME).toBe("dmarc-reporties-ingest");
    expect(resolved.env.processor.vars.TELEMETRY_SERVICE_NAME).toBe("dmarc-reporties-processor");
    expect(resolved.env.processor.analytics_engine_datasets).toEqual(
      tracked.env.processor.analytics_engine_datasets,
    );
    expect(resolved.env.app.analytics_engine_datasets).toEqual(
      tracked.env.app.analytics_engine_datasets,
    );
    expect(resolved.env.app.services).toEqual(tracked.env.app.services);

    expect(resolved.env.ingest.secrets_store_secrets.at(-1)).toEqual({
      binding: "OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE",
      store_id: "00000000000000000000000000000000",
      secret_name: "OUT_OF_SCOPE_MAIL_FORWARD_TO",
    });
    expect(resolved.env.app.secrets_store_secrets.at(-1)).toEqual({
      binding: "ACCESS_ADMIN_IDENTITIES_STORE",
      store_id: "00000000000000000000000000000000",
      secret_name: "ACCESS_ADMIN_IDENTITIES",
    });
    expect(resolved.env.mcp.secrets_store_secrets.at(-1)).toEqual({
      binding: "MCP_AUTH_TOKEN_STORE",
      store_id: "00000000000000000000000000000000",
      secret_name: "MCP_AUTH_TOKEN",
    });
    for (const workerName of ["ingest", "processor", "app", "report_auth_dns", "mcp", "public"]) {
      expect(resolved.env[workerName].secrets.required).toEqual([]);
    }
    expect(resolved.env.smtp_probe.secrets).toBeUndefined();
    expect(resolved.env.relay.secrets_store_secrets).toEqual(
      tracked.env.relay.secrets_store_secrets,
    );
  });

  it("rejects a duplicate staging Store overlay binding", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "staging.json");
    const tracked = ts.parseConfigFileTextToJson(
      path.join(repositoryRoot, "wrangler.jsonc"),
      readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
    ).config;
    tracked.env.ingest.secrets_store_secrets.push({
      binding: "OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE",
      store_id: "00000000000000000000000000000000",
      secret_name: "OUT_OF_SCOPE_MAIL_FORWARD_TO",
    });
    writeFileSync(input, JSON.stringify(tracked));

    const result = runResolver(input, output);

    expect(result.status).toBe(1);
    expect(result.error).toContain("already declares OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE");
    expect(existsSync(output)).toBe(false);
  });

  it("rejects staging-only Store bindings in the production resolver", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "production.json");
    const tracked = ts.parseConfigFileTextToJson(
      path.join(repositoryRoot, "wrangler.jsonc"),
      readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
    ).config;
    tracked.env.ingest.secrets_store_secrets.push({
      binding: "OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE",
      store_id: "00000000000000000000000000000000",
      secret_name: "OUT_OF_SCOPE_MAIL_FORWARD_TO",
    });
    writeFileSync(input, JSON.stringify(tracked));

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(productionValues) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain(
      "protected secretStoreIds.ingest.OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE",
    );
    expect(existsSync(output)).toBe(false);
  });

  it("requires protected production values and resolves isolated production names without printing them", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const missingProtectedConfig = runResolver(input, output, resolvedValues, "production");
    expect(missingProtectedConfig.status).toBe(1);
    expect(missingProtectedConfig.error).toContain("DEPLOYMENT_PROTECTED_CONFIG");

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(productionValues) },
      "production",
    );
    const resolved = JSON.parse(readFileSync(output, "utf8"));

    expect(result).toMatchObject({ error: "", output: "", status: 0 });
    expect(resolved.env.app.name).toBe("prd-trustheader-app");
    for (const workerName of [
      "ingest",
      "processor",
      "app",
      "report_auth_dns",
      "mcp",
      "public",
      "smtp_probe",
    ]) {
      expect(resolved.env[workerName].vars.DEPLOYMENT_ENVIRONMENT_NAME).toBe("production");
    }
    for (const [workerName, worker] of Object.entries(resolved.env)) {
      expect(worker.observability.logs.enabled, `${workerName} logs`).toBe(true);
      // The relay Workers have no in-code exporter and keep native traces.
      expect(worker.observability.traces.enabled, `${workerName} traces`).toBe(
        ["relay", "relay_control"].includes(workerName),
      );
    }
    expect(resolved.env.processor.analytics_engine_datasets[0].dataset).toBe("prd-trustheader");
    expect(resolved.env.app.analytics_engine_datasets[0].dataset).toBe("prd-trustheader");
    expect(resolved.env.ingest.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-ingest");
    expect(resolved.env.processor.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-processor");
    for (const workerName of ["ingest", "processor", "app", "report_auth_dns", "mcp", "public"]) {
      expect(resolved.env[workerName].secrets.required).toEqual(
        ts.parseConfigFileTextToJson(input, readFileSync(input, "utf8")).config.env[workerName]
          .secrets.required,
      );
    }
    expect(resolved.env.ingest.secrets_store_secrets).not.toContainEqual(
      expect.objectContaining({ binding: "OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE" }),
    );
    expect(resolved.env.app.secrets_store_secrets).not.toContainEqual(
      expect.objectContaining({ binding: "ACCESS_ADMIN_IDENTITIES_STORE" }),
    );
    expect(resolved.env.mcp.secrets_store_secrets).not.toContainEqual(
      expect.objectContaining({ binding: "MCP_AUTH_TOKEN_STORE" }),
    );
    expect(resolved.env.app.routes[0].pattern).toBe(productionValues.hostnames.routes.app[0]);
    expect(resolved.env.app.d1_databases[0].database_id).toBe(
      productionValues.identifiers.d1DatabaseId,
    );
    expect(resolved.env.app.kv_namespaces[0].id).toBe(productionValues.identifiers.kvNamespaceId);
    expect(resolved.env.public.services).toContainEqual({
      binding: "CHAT_PRODUCT",
      service: "prd-trustheader-app",
      entrypoint: "ChatProductEntrypoint",
      props: { tenantId: "default" },
    });
    for (const [workerName, worker] of Object.entries(resolved.env)) {
      for (const secret of worker.secrets_store_secrets ?? []) {
        expect(secret.secret_name).toBe(
          productionValues.identifiers.secretNames[workerName][secret.binding],
        );
        expect(secret.secret_name).toMatch(/^PRODUCTION_/);
      }
    }
    expect(JSON.stringify(resolved)).not.toContain('dmarc-reporties-app"');
  });

  it("expands every contiguous protected public route without changing tracked staging routes", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    values.hostnames.routes.public = {
      0: "public.example.test",
      1: "mta-sts.first.example.test",
      2: "mta-sts.second.example.test",
    };

    const productionOutput = path.join(outputRoot, "production.json");
    const production = runResolver(
      input,
      productionOutput,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );
    const resolvedProduction = JSON.parse(readFileSync(productionOutput, "utf8"));

    expect(production).toMatchObject({ error: "", output: "", status: 0 });
    expect(resolvedProduction.env.public.routes).toEqual([
      { pattern: "public.example.test", custom_domain: true },
      { pattern: "mta-sts.first.example.test", custom_domain: true },
      { pattern: "mta-sts.second.example.test", custom_domain: true },
    ]);

    const stagingOutput = path.join(outputRoot, "staging.json");
    const staging = runResolver(input, stagingOutput);
    const resolvedStaging = JSON.parse(readFileSync(stagingOutput, "utf8"));
    const tracked = ts.parseConfigFileTextToJson(input, readFileSync(input, "utf8")).config;

    expect(staging).toMatchObject({ error: "", output: "", status: 0 });
    expect(resolvedStaging.env.public.routes).toEqual(tracked.env.public.routes);
  });

  it.each([
    ["an empty public map", (values) => (values.hostnames.routes.public = {})],
    [
      "a sparse public map",
      (values) =>
        (values.hostnames.routes.public = {
          0: "public.example.test",
          2: "mta-sts.second.example.test",
        }),
    ],
    [
      "an unexpected route worker",
      (values) => (values.hostnames.routes.unexpected = { 0: "private-sentinel.example.test" }),
    ],
    [
      "URL syntax instead of a hostname",
      (values) =>
        (values.hostnames.routes.public[0] = "https://private-sentinel.example.test/path"),
    ],
    [
      "a canonical collision across workers",
      (values) => (values.hostnames.routes.public[0] = "APP.EXAMPLE.TEST"),
    ],
  ])("rejects %s without writing or disclosing protected values", (_label, mutate) => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "production.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    mutate(values);

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(existsSync(output)).toBe(false);
    expect(`${result.output}${result.error}`).not.toContain("private-sentinel");
  });

  it("fails closed when a production secret-name mapping is missing", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    delete values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE;

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("protected secretNames.app.ACCESS_POLICY_AUD_STORE");
    expect(existsSync(output)).toBe(false);
  });

  it("fails closed when a production worker secret-name mapping is malformed", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    values.identifiers.secretNames.processor = "PRODUCTION_NOT_A_MAPPING";

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("protected secretNames.processor");
    expect(existsSync(output)).toBe(false);
  });

  it("rejects an unprefixed staging secret name in the production mapping", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE = "ACCESS_POLICY_AUD";

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("must equal PRODUCTION_ACCESS_POLICY_AUD");
    expect(existsSync(output)).toBe(false);
  });

  it("rejects a production secret name that does not match its tracked staging name", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    const values = structuredClone(productionValues);
    values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE = "PRODUCTION_WRONG_SECRET";

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("must equal PRODUCTION_ACCESS_POLICY_AUD");
    expect(existsSync(output)).toBe(false);
  });

  it("rejects a production-prefixed secret name in tracked staging configuration", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    const trackedConfig = readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8");
    writeFileSync(
      input,
      trackedConfig.replace(
        '"secret_name": "TELEMETRY_SUBJECT_KEY_SECRET"',
        '"secret_name": "PRODUCTION_TELEMETRY_SUBJECT_KEY_SECRET"',
      ),
    );

    const result = runResolver(input, output);

    expect(result.status).toBe(1);
    expect(result.error).toContain("staging ingest.TELEMETRY_SUBJECT_KEY_SECRET_STORE");
    expect(existsSync(output)).toBe(false);
  });
});
