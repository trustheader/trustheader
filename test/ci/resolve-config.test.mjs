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

import { afterEach, describe, expect, it } from "vitest";

import { parseJsonc } from "../../scripts/shared/jsonc.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const resolverScript = path.join(repositoryRoot, "scripts/ci/resolve-config.mjs");
const temporaryPaths = [];
const productionValues = {
  sendEmailAllowedDestinationAddresses: ["notifications@example.test"],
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

/** The tracked template with the one tracked placeholder an operator fills in by hand. */
function writeOperatorConfig(fileName) {
  const template = readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8");
  writeFileSync(fileName, template.replaceAll("otlp.example.invalid", "otlp.example.test"));
}

function runResolverArgs(args, environment = {}) {
  const env = { ...process.env };
  delete env.DEPLOYMENT_PROTECTED_CONFIG;
  delete env.D1_DATABASE_ID;
  delete env.KV_NAMESPACE_ID;
  Object.assign(env, environment);
  try {
    return {
      output: execFileSync(process.execPath, [resolverScript, ...args], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
      error: "",
      status: 0,
    };
  } catch (error) {
    return { output: error.stdout, error: error.stderr, status: error.status };
  }
}

function runResolver(input, output, environment = {}, deploymentEnvironment = "production") {
  return runResolverArgs(
    ["--input", input, "--output", output, "--deployment-environment", deploymentEnvironment],
    environment,
  );
}

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    rmSync(temporaryPath, { force: true, recursive: true });
  }
});

describe("deployment configuration resolution", () => {
  it("resolves --preflight without any environment variables or credentials", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.dry-run.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolverArgs(["--preflight", "--input", input, "--output", output]);

    expect(result).toMatchObject({ error: "", output: "", status: 0 });
    expect(statSync(output).mode & 0o777).toBe(0o600);
    const resolved = JSON.parse(readFileSync(output, "utf8"));
    expect(resolved.env.mcp.vars.REPORTING_DOMAIN).toBe("reports.example.invalid");
    expect(resolved.env.app.name).toBe("prd-trustheader-app");
    for (const name of ["app", "processor"]) {
      expect(resolved.env[name].send_email[0].allowed_destination_addresses).toEqual([
        "alerts@example.invalid",
      ]);
    }
    expect(resolved.env.app.d1_databases[0].database_id).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(resolved.env.app.kv_namespaces[0].id).toBe("00000000000000000000000000000001");
    expect(path.isAbsolute(resolved.env.app.main)).toBe(true);
    expect(path.isAbsolute(resolved.env.app.assets.directory)).toBe(true);
    expect(path.isAbsolute(resolved.env.processor.d1_databases[0].migrations_dir)).toBe(true);
    expect(path.isAbsolute(resolved.env.smtp_probe.containers[0].image)).toBe(true);
    expect(resolved.env.app.vars.ACCESS_TEAM_DOMAIN).toBeUndefined();
    expect(resolved.env.app.vars.ACCESS_POLICY_AUD).toBeUndefined();
    expect(resolved.env.app.vars.DEPLOYMENT_ENVIRONMENT_NAME).toBe("production");
  });

  it("refuses --preflight when DEPLOYMENT_PROTECTED_CONFIG is set or combined with --deployment-environment", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "preflight.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const withSecret = runResolverArgs(["--preflight", "--input", input, "--output", output], {
      DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(productionValues),
    });
    expect(withSecret.status).toBe(1);
    expect(withSecret.error).toContain("DEPLOYMENT_PROTECTED_CONFIG");
    expect(existsSync(output)).toBe(false);

    const combined = runResolverArgs([
      "--preflight",
      "--deployment-environment",
      "production",
      "--input",
      input,
      "--output",
      output,
    ]);
    expect(combined.status).toBe(1);
    expect(combined.error).toContain("mutually exclusive");
    expect(existsSync(output)).toBe(false);
  });

  it("rejects the retired staging deployment environment", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "staging.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(productionValues) },
      "staging",
    );

    expect(result.status).toBe(1);
    expect(result.error).toContain("unknown deployment environment staging");
    expect(existsSync(output)).toBe(false);
  });

  it("refuses output paths inside the repository root", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const insideOutput = path.join(inputRoot, "wrangler.resolved.json");
    copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);

    const result = runResolverArgs(["--preflight", "--input", input, "--output", insideOutput]);

    expect(result.status).toBe(1);
    expect(result.error).toContain("outside the repository");
    expect(existsSync(insideOutput)).toBe(false);
  });

  it("rejects any retired sta-trustheader string in tracked configuration", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "preflight.json");
    const trackedConfig = readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8");
    writeFileSync(input, trackedConfig.replace("prd-trustheader-app", "sta-trustheader-app"));

    const result = runResolverArgs(["--preflight", "--input", input, "--output", output]);

    expect(result.status).toBe(1);
    expect(result.error).toContain("retired staging prefix");
    expect(existsSync(output)).toBe(false);
  });

  it("requires protected production values and resolves production configuration without printing them", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    writeOperatorConfig(input);

    const missingProtectedConfig = runResolver(input, output, {}, "production");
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
      expect(worker.observability.traces.enabled, `${workerName} traces`).toBe(
        ["relay", "relay_control"].includes(workerName),
      );
    }
    expect(resolved.env.processor.analytics_engine_datasets[0].dataset).toBe("prd-trustheader");
    expect(resolved.env.app.analytics_engine_datasets[0].dataset).toBe("prd-trustheader");
    expect(resolved.env.ingest.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-ingest");
    expect(resolved.env.processor.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-processor");
    expect(resolved.env.app.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-app");
    expect(resolved.env.report_auth_dns.vars.TELEMETRY_SERVICE_NAME).toBe(
      "prd-trustheader-report-authorization-dns",
    );
    expect(resolved.env.mcp.vars.REPORTING_DOMAIN).toBe("reports.example.test");
    expect(resolved.env.mcp.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-mcp");
    expect(resolved.env.smtp_probe.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-smtp-probe");
    expect(resolved.env.public.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-public");
    expect(resolved.env.relay_control.vars.TELEMETRY_SERVICE_NAME).toBe(
      "prd-trustheader-relay-control",
    );
    expect(resolved.env.relay.vars.TELEMETRY_SERVICE_NAME).toBe("prd-trustheader-relay");
    expect(resolved.env.processor.send_email[0].allowed_destination_addresses).toEqual([
      "notifications@example.test",
    ]);
    expect(resolved.env.app.send_email[0].allowed_destination_addresses).toEqual([
      "notifications@example.test",
    ]);
    for (const workerName of ["ingest", "processor", "app", "report_auth_dns", "mcp", "public"]) {
      expect(resolved.env[workerName].secrets.required).toEqual(
        parseJsonc(readFileSync(input, "utf8"), input).env[workerName].secrets.required,
      );
    }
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
    expect(JSON.stringify(resolved)).not.toContain("sta-trustheader");
  });

  it.each([
    ["the untouched template", () => {}, "OTLP_EXPORT_ENDPOINT"],
    [
      "a placeholder database identifier",
      (values) => {
        values.identifiers.d1DatabaseId = "00000000-0000-4000-8000-000000000001";
      },
      "database_id",
    ],
    [
      "a placeholder store identifier",
      (values) => {
        values.identifiers.secretStoreIds["app.ACCESS_POLICY_AUD_STORE"] = "0".repeat(32);
      },
      "store_id",
    ],
    [
      "a placeholder hostname",
      (values) => {
        values.hostnames.vars.app.APPLICATION_BASE_URL = "https://app.example.invalid";
      },
      "APPLICATION_BASE_URL",
    ],
  ])("refuses to resolve %s for deployment", (label, mutate, field) => {
    const input = path.join(temporaryDirectory("dmarc-reporties-config-input-"), "wrangler.jsonc");
    const output = path.join(temporaryDirectory("dmarc-reporties-config-output-"), "resolved.json");
    if (label === "the untouched template") {
      copyFileSync(path.join(repositoryRoot, "wrangler.jsonc"), input);
    } else {
      writeOperatorConfig(input);
    }
    const values = structuredClone(productionValues);
    mutate(values);

    const result = runResolver(input, output, {
      DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values),
    });

    expect(result.status).toBe(1);
    expect(result.error).toContain("is still the template placeholder");
    expect(result.error).toContain(field);
    expect(existsSync(output)).toBe(false);
  });

  it("expands every contiguous protected public route without changing preflight routes", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    writeOperatorConfig(input);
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

    const preflightOutput = path.join(outputRoot, "preflight.json");
    const preflight = runResolverArgs([
      "--preflight",
      "--input",
      input,
      "--output",
      preflightOutput,
    ]);
    const resolvedPreflight = JSON.parse(readFileSync(preflightOutput, "utf8"));
    const tracked = parseJsonc(readFileSync(input, "utf8"), input);

    expect(preflight).toMatchObject({ error: "", output: "", status: 0 });
    expect(resolvedPreflight.env.public.routes).toEqual(tracked.env.public.routes);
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
    writeOperatorConfig(input);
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

  it("fails closed when a production secret-name mapping is missing, unprefixed, or mismatched", () => {
    const cases = [
      (values) => delete values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE,
      (values) => (values.identifiers.secretNames.processor = "PRODUCTION_NOT_A_MAPPING"),
      (values) =>
        (values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE = "ACCESS_POLICY_AUD"),
      (values) =>
        (values.identifiers.secretNames.app.ACCESS_POLICY_AUD_STORE = "PRODUCTION_WRONG_SECRET"),
    ];
    for (const mutate of cases) {
      const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
      const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
      const input = path.join(inputRoot, "wrangler.jsonc");
      const output = path.join(outputRoot, "wrangler.resolved.json");
      writeOperatorConfig(input);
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
    }
  });

  it.each([
    ["missing list", undefined],
    ["missing processor", { app: ["private-sentinel@example.test"] }],
    ["missing app", { processor: ["private-sentinel@example.test"] }],
    ["empty list", []],
    ["empty app", { processor: ["private-sentinel@example.test"], app: [] }],
    ["preflight placeholder", ["alerts@example.invalid"]],
  ])("rejects %s before writing production email destinations", (_, destinations) => {
    const input = path.join(repositoryRoot, "wrangler.jsonc");
    const output = path.join(temporaryDirectory("dmarc-reporties-config-output-"), "resolved.json");
    const result = runResolver(input, output, {
      DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify({
        ...productionValues,
        sendEmailAllowedDestinationAddresses: destinations,
      }),
    });
    expect(result.status).toBe(1);
    expect(result.error).toContain("sendEmailAllowedDestinationAddresses");
    expect(result.error + result.output).not.toContain("@");
    expect(existsSync(output)).toBe(false);
  });

  it("injects shared sendEmailAllowedDestinationAddresses from protected config without touching relay", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    const output = path.join(outputRoot, "wrangler.resolved.json");
    writeOperatorConfig(input);

    const values = structuredClone(productionValues);
    values.sendEmailAllowedDestinationAddresses = ["ops-alerts@example.test"];
    const result = runResolver(
      input,
      output,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(values) },
      "production",
    );

    expect(result).toMatchObject({ error: "", output: "", status: 0 });
    const resolved = JSON.parse(readFileSync(output, "utf8"));
    expect(resolved.env.processor.send_email[0].allowed_destination_addresses).toEqual([
      "ops-alerts@example.test",
    ]);
    expect(resolved.env.app.send_email[0].allowed_destination_addresses).toEqual([
      "ops-alerts@example.test",
    ]);
    expect(resolved.env.relay.send_email[0].allowed_destination_addresses).toBeUndefined();
  });

  it("supports per-worker sendEmailAllowedDestinationAddresses maps and rejects malformed values without disclosing them", () => {
    const inputRoot = temporaryDirectory("dmarc-reporties-config-input-");
    const outputRoot = temporaryDirectory("dmarc-reporties-config-output-");
    const input = path.join(inputRoot, "wrangler.jsonc");
    writeOperatorConfig(input);

    const perWorker = structuredClone(productionValues);
    perWorker.sendEmailAllowedDestinationAddresses = {
      processor: ["processor-alerts@example.test"],
      app: ["app-alerts@example.test"],
    };
    const okOutput = path.join(outputRoot, "per-worker.json");
    const okResult = runResolver(
      input,
      okOutput,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(perWorker) },
      "production",
    );
    expect(okResult).toMatchObject({ error: "", output: "", status: 0 });
    const resolved = JSON.parse(readFileSync(okOutput, "utf8"));
    expect(resolved.env.processor.send_email[0].allowed_destination_addresses).toEqual([
      "processor-alerts@example.test",
    ]);
    expect(resolved.env.app.send_email[0].allowed_destination_addresses).toEqual([
      "app-alerts@example.test",
    ]);

    const invalid = structuredClone(productionValues);
    invalid.sendEmailAllowedDestinationAddresses = ["not-an-email-private-sentinel"];
    const badOutput = path.join(outputRoot, "invalid.json");
    const badResult = runResolver(
      input,
      badOutput,
      { DEPLOYMENT_PROTECTED_CONFIG: JSON.stringify(invalid) },
      "production",
    );
    expect(badResult.status).toBe(1);
    expect(existsSync(badOutput)).toBe(false);
    expect(`${badResult.output}${badResult.error}`).not.toContain("private-sentinel");
  });
});
