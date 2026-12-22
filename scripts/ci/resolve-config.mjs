#!/usr/bin/env node
/* global console */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { parseJsonc as parseJsoncText } from "../shared/jsonc.mjs";

import { applyProtectedRoutes } from "./protected-routes.mjs";

const PROTECTED_CONFIG_ENVIRONMENT = "DEPLOYMENT_PROTECTED_CONFIG";
const PREFLIGHT_D1_DATABASE_ID = "00000000-0000-4000-8000-000000000001";
const PREFLIGHT_KV_NAMESPACE_ID = "00000000000000000000000000000001";
const HOST_VARIABLE_NAMES = new Set([
  "REPORTING_DOMAIN",
  "NOTIFICATION_FROM_ADDRESS",
  "RELAY_FROM_ADDRESS",
  "APPLICATION_BASE_URL",
  "PUBLIC_HOSTED_ASSET_ORIGIN",
]);
const d1DatabaseIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const kvNamespaceIdPattern =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const RETIRED_STAGING_PREFIX = "sta-trustheader";
const PRODUCTION_RESOURCE_PREFIX = "prd-trustheader";
const PRODUCTION_COMPATIBILITY_ASSIGNMENTS = Object.freeze({
  telemetryServiceNames: Object.freeze({
    ingest: "prd-trustheader-ingest",
    processor: "prd-trustheader-processor",
    app: "prd-trustheader-app",
    report_auth_dns: "prd-trustheader-report-authorization-dns",
    mcp: "prd-trustheader-mcp",
    smtp_probe: "prd-trustheader-smtp-probe",
    public: "prd-trustheader-public",
    relay_control: "prd-trustheader-relay-control",
    relay: "prd-trustheader-relay",
  }),
  analyticsDataset: "prd-trustheader",
});
// The tracked file is a template: `.invalid` hosts and all-zero identifiers stand
// for values an operator supplies. RFC 2606 reserves `.invalid`, so neither can
// be a real value.
const PLACEHOLDER_HOST = /\.invalid(?=[/:?#]|$)/iu;
const PLACEHOLDER_ID = /^0{8}-0{4}-[0-9a-f]{4}-[0-9a-f]{4}-0{11}[0-9a-f]$|^0{31}[0-9a-f]$/iu;
const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function fail(message) {
  throw new Error(message);
}

function parseArguments(argumentsList) {
  const options = { preflight: false };
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === "--preflight") {
      if (options.preflight) fail("duplicate --preflight argument");
      options.preflight = true;
      continue;
    }
    if (!["--input", "--output", "--deployment-environment"].includes(argument)) {
      fail("expected --input, --output, and either --deployment-environment or --preflight");
    }
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for ${argument}`);
    const key = argument.slice(2).replaceAll("-", "_");
    if (options[key] !== undefined) fail(`duplicate ${argument} argument`);
    options[key] = value;
    index += 1;
  }
  if (typeof options.input !== "string" || typeof options.output !== "string") {
    fail("--input and --output are required");
  }
  if (options.preflight && options.deployment_environment !== undefined) {
    fail("--preflight and --deployment-environment are mutually exclusive");
  }
  if (!options.preflight && typeof options.deployment_environment !== "string") {
    fail("either --deployment-environment or --preflight is required");
  }
  return options;
}

function valueFromEnvironment(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "")
    fail(`required environment variable ${name} is missing`);
  return value.trim();
}

function parseJson(text, label) {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      fail(`${label} must be an object`);
    return value;
  } catch {
    fail(`${label} is invalid JSON`);
  }
}

function parseJsonc(fileName, text) {
  let parsed;
  try {
    parsed = parseJsoncText(text, fileName);
  } catch (error) {
    fail(`unable to parse tracked configuration: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("tracked configuration must be a JSONC object");
  }
  return parsed;
}

function isOutside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function absolutePathIfNeeded(value, repositoryRoot, outputOutsideRepository) {
  if (!outputOutsideRepository || path.isAbsolute(value)) return value;
  return path.resolve(repositoryRoot, value);
}

function isLocalContainerImagePath(value) {
  return (
    path.isAbsolute(value) ||
    value.startsWith(".") ||
    /^Dockerfile(?:\..+)?$/u.test(path.basename(value))
  );
}

function requiredObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(`${label} is required`);
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "") fail(`${label} is required`);
  return value.trim();
}

function requiredWorker(config, workerName) {
  return requiredObject(
    requiredObject(config.env, "tracked configuration environments")[workerName],
    `tracked ${workerName} Worker`,
  );
}

function assertNoRetiredStagingPrefix(value, label = "configuration") {
  if (typeof value === "string") {
    if (value.includes(RETIRED_STAGING_PREFIX)) {
      fail(`${label} contains retired staging prefix ${RETIRED_STAGING_PREFIX}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoRetiredStagingPrefix(value[index], `${label}[${index}]`);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nestedValue] of Object.entries(value)) {
      assertNoRetiredStagingPrefix(nestedValue, `${label}.${key}`);
    }
  }
}

function assertNoPlaceholders(value, label) {
  if (typeof value === "string") {
    if (PLACEHOLDER_HOST.test(value) || PLACEHOLDER_ID.test(value)) {
      fail(`${label} is still the template placeholder`);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      assertNoPlaceholders(nested, `${label}.${key}`);
    }
  }
}

function assertProductionResourcePrefix(config, expectedPrefix) {
  assertNoRetiredStagingPrefix(config, "tracked configuration");
  for (const [workerName, worker] of Object.entries(
    requiredObject(config.env, "tracked configuration environments"),
  )) {
    const name = requiredString(worker?.name, `tracked ${workerName}.name`);
    if (!name.startsWith(expectedPrefix)) {
      fail(`tracked ${workerName}.name must use resource prefix ${expectedPrefix}`);
    }
  }
}

function assertTrackedProductionCompatibilityAssignments(config) {
  const processor = requiredWorker(config, "processor");
  const app = requiredWorker(config, "app");
  const processorDataset = processor.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  const appDataset = app.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  for (const [workerName, expectedServiceName] of Object.entries(
    PRODUCTION_COMPATIBILITY_ASSIGNMENTS.telemetryServiceNames,
  )) {
    const worker = requiredWorker(config, workerName);
    if (worker.vars?.TELEMETRY_SERVICE_NAME !== expectedServiceName) {
      fail("tracked compatibility assignments must use the production assignments");
    }
  }
  if (
    processorDataset?.dataset !== PRODUCTION_COMPATIBILITY_ASSIGNMENTS.analyticsDataset ||
    appDataset?.dataset !== PRODUCTION_COMPATIBILITY_ASSIGNMENTS.analyticsDataset
  ) {
    fail("tracked compatibility assignments must use the production assignments");
  }
}

// The frozen Grafana Knowledge Graph vocabulary for deployment.environment.name.
const TELEMETRY_ENVIRONMENT_NAMES = Object.freeze(["production", "test"]);

function requiredTelemetryEnvironmentName(value) {
  if (!TELEMETRY_ENVIRONMENT_NAMES.includes(value))
    fail("selected telemetry environment name must be production or test");
  return value;
}

// Every Worker that exports direct OTLP gets the same environment name, so the
// exporter can stamp deployment.environment.name on its resource.
function applyTelemetryEnvironmentName(config, name) {
  for (const worker of Object.values(config.env)) {
    if (worker?.vars?.OTLP_EXPORT_ENDPOINT !== undefined) {
      worker.vars.DEPLOYMENT_ENVIRONMENT_NAME = name;
    }
  }
}

// Workers with the direct OTLP exporter export traces in code
// (src/observability/otlp.ts) so they carry deployment.environment.name.
// Cloudflare's native Workers trace export cannot, and would add a second set of
// services named after the scripts, so whatever the tracked file says it is
// off for them. Workers without the exporter (the relays) keep native traces,
// or they would have none. Native logs are kept everywhere.
function disableNativeTraces(config) {
  for (const worker of Object.values(config.env)) {
    if (worker?.observability === undefined || worker.observability === null) continue;
    if (worker.vars?.OTLP_EXPORT_ENDPOINT === undefined) continue;
    worker.observability.traces = { ...worker.observability.traces, enabled: false };
  }
}

async function loadEnvironmentDefinition(deploymentEnvironment) {
  const definitionPath = path.resolve(
    import.meta.dirname,
    "../../config/deployment-environments.json",
  );
  const definition = parseJson(
    await readFile(definitionPath, "utf8"),
    "deployment environment definition",
  );
  const identifier = requiredObject(definition.identifier, "deployment environment identifier");
  if (
    identifier.name !== "deploymentEnvironment" ||
    identifier.cliFlag !== "--deployment-environment"
  ) {
    fail("deployment environment identifier is malformed");
  }
  if (
    !Array.isArray(identifier.allowedValues) ||
    !identifier.allowedValues.includes(deploymentEnvironment)
  ) {
    fail(`unknown deployment environment ${deploymentEnvironment}`);
  }
  const environment = requiredObject(
    requiredObject(definition.environments, "deployment environments")[deploymentEnvironment],
    "selected deployment environment",
  );
  const configurationSource = requiredString(
    environment.configurationSource,
    "selected configuration source",
  );
  if (configurationSource !== "protected-environment")
    fail("selected configuration source is unsupported");
  return {
    configurationSource,
    resourcePrefix: requiredString(environment.resourcePrefix, "selected resource prefix"),
    telemetryEnvironmentName: requiredTelemetryEnvironmentName(
      environment.telemetryEnvironmentName,
    ),
  };
}

function validateIdentifiers(values) {
  if (!d1DatabaseIdPattern.test(values.D1_DATABASE_ID)) fail("D1_DATABASE_ID must be a UUID");
  if (!kvNamespaceIdPattern.test(values.KV_NAMESPACE_ID))
    fail("KV_NAMESPACE_ID must be a namespace identifier");
}

function protectedEnvironmentValues() {
  const protectedConfig = parseJson(
    valueFromEnvironment(PROTECTED_CONFIG_ENVIRONMENT),
    "protected deployment configuration",
  );
  const identifiers = requiredObject(protectedConfig.identifiers, "protected identifiers");
  const values = {
    D1_DATABASE_ID: requiredString(identifiers.d1DatabaseId, "protected d1DatabaseId"),
    KV_NAMESPACE_ID: requiredString(identifiers.kvNamespaceId, "protected kvNamespaceId"),
  };
  validateIdentifiers(values);
  return { ...protectedConfig, identifiers, values };
}

function protectedValue(values, group, key) {
  return requiredString(
    requiredObject(values.identifiers[group], `protected ${group}`)[key],
    `protected ${group}.${key}`,
  );
}

function protectedSecretName(values, workerName, binding, trackedSecretName) {
  const secretNames = requiredObject(values.identifiers.secretNames, "protected secretNames");
  const workerSecretNames = requiredObject(
    secretNames[workerName],
    `protected secretNames.${workerName}`,
  );
  const label = `protected secretNames.${workerName}.${binding}`;
  const secretName = requiredString(workerSecretNames[binding], label);
  const expectedSecretName = `PRODUCTION_${requiredString(
    trackedSecretName,
    `tracked secret name for ${workerName}.${binding}`,
  )}`;
  if (secretName !== expectedSecretName) fail(`${label} must equal ${expectedSecretName}`);
  return secretName;
}

function protectedHostValue(values, group, workerName, variableName) {
  const workers = requiredObject(values.hostnames?.[group], `protected hostnames.${group}`);
  const worker = requiredObject(workers[workerName], `protected hostnames.${group}.${workerName}`);
  return requiredString(
    worker[variableName],
    `protected hostnames.${group}.${workerName}.${variableName}`,
  );
}

function resolveEnvironmentConfig(config, values, repositoryRoot) {
  if (config.env === null || typeof config.env !== "object")
    fail("tracked configuration must define env");
  let matchedD1 = 0;
  let matchedKv = 0;
  for (const environment of Object.values(config.env)) {
    if (environment === null || typeof environment !== "object")
      fail("every Worker environment must be an object");
    if (typeof environment.main === "string")
      environment.main = absolutePathIfNeeded(environment.main, repositoryRoot, true);
    if (typeof environment.assets?.directory === "string") {
      environment.assets.directory = absolutePathIfNeeded(
        environment.assets.directory,
        repositoryRoot,
        true,
      );
    }
    for (const container of environment.containers ?? []) {
      if (typeof container?.image === "string" && isLocalContainerImagePath(container.image)) {
        container.image = absolutePathIfNeeded(container.image, repositoryRoot, true);
      }
    }
    for (const binding of environment.d1_databases ?? []) {
      if (binding?.binding === "DB") {
        binding.database_id = values.D1_DATABASE_ID;
        matchedD1 += 1;
      }
      if (typeof binding?.migrations_dir === "string")
        binding.migrations_dir = absolutePathIfNeeded(binding.migrations_dir, repositoryRoot, true);
    }
    for (const binding of environment.kv_namespaces ?? []) {
      if (binding?.binding === "CACHE") {
        binding.id = values.KV_NAMESPACE_ID;
        matchedKv += 1;
      }
    }
  }
  if (matchedD1 === 0 || matchedKv === 0)
    fail("tracked configuration is missing required DB or CACHE bindings");
  const app = config.env.app;
  if (app === null || typeof app !== "object")
    fail("tracked configuration is missing the app Worker");
  if (app.vars === null || typeof app.vars !== "object") fail("app Worker is missing vars");
  delete app.vars.ACCESS_TEAM_DOMAIN;
  delete app.vars.ACCESS_POLICY_AUD;
}

function validateAllowedEmailAddresses(addresses, label) {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    fail(`${label} must be a non-empty array of email addresses`);
  }
  const normalized = [];
  const seen = new Set();
  for (const entry of addresses) {
    if (typeof entry !== "string") {
      fail(`${label} must contain valid email addresses`);
    }
    const trimmed = entry.trim();
    if (
      trimmed !== entry ||
      trimmed.length === 0 ||
      trimmed.length > 320 ||
      !EMAIL_ADDRESS_PATTERN.test(trimmed) ||
      trimmed.toLowerCase().endsWith(".invalid") ||
      [...trimmed].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code < 32 || code === 127;
      })
    ) {
      fail(`${label} must contain valid email addresses`);
    }
    const canonical = trimmed.toLowerCase();
    if (seen.has(canonical)) {
      fail(`${label} must not contain duplicate email addresses`);
    }
    seen.add(canonical);
    normalized.push(trimmed);
  }
  return normalized;
}

function protectedEmailDestinationsFor(protectedConfig, workerName) {
  const configured = protectedConfig.sendEmailAllowedDestinationAddresses;
  if (Array.isArray(configured)) {
    return validateAllowedEmailAddresses(
      configured,
      "protected sendEmailAllowedDestinationAddresses",
    );
  }
  if (configured === null || typeof configured !== "object") {
    fail("protected sendEmailAllowedDestinationAddresses must be an array or worker map");
  }
  const workerConfigured = configured[workerName];
  return validateAllowedEmailAddresses(
    workerConfigured,
    `protected sendEmailAllowedDestinationAddresses.${workerName}`,
  );
}

function resolveProtectedValues(config, protectedConfig) {
  applyProtectedRoutes(config, protectedConfig);
  for (const [workerName, worker] of Object.entries(config.env)) {
    for (const rateLimit of worker.ratelimits ?? []) {
      rateLimit.namespace_id = protectedValue(
        protectedConfig,
        "rateLimitNamespaceIds",
        `${workerName}.${rateLimit.name}`,
      );
    }
    for (const secret of worker.secrets_store_secrets ?? []) {
      secret.store_id = protectedValue(
        protectedConfig,
        "secretStoreIds",
        `${workerName}.${secret.binding}`,
      );
      secret.secret_name = protectedSecretName(
        protectedConfig,
        workerName,
        secret.binding,
        secret.secret_name,
      );
    }
    for (const emailBinding of worker.send_email ?? []) {
      if ((workerName === "app" || workerName === "processor") && emailBinding.name === "EMAIL") {
        emailBinding.allowed_destination_addresses = protectedEmailDestinationsFor(
          protectedConfig,
          workerName,
        );
      }
    }
    for (const [variableName, value] of Object.entries(worker.vars ?? {})) {
      if (typeof value === "string" && HOST_VARIABLE_NAMES.has(variableName)) {
        worker.vars[variableName] = protectedHostValue(
          protectedConfig,
          "vars",
          // MCP presents the same reporting records as the app.
          workerName === "mcp" && variableName === "REPORTING_DOMAIN" ? "app" : workerName,
          variableName,
        );
      }
    }
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const inputPath = path.resolve(options.input);
  const outputPath = path.resolve(options.output);
  const repositoryRoot = path.dirname(inputPath);
  if (path.basename(inputPath) !== "wrangler.jsonc")
    fail("input must be the tracked wrangler.jsonc file");
  if (!isOutside(repositoryRoot, outputPath))
    fail("output must be an ephemeral path outside the repository");

  const config = parseJsonc(inputPath, await readFile(inputPath, "utf8"));
  assertTrackedProductionCompatibilityAssignments(config);

  if (options.preflight) {
    if ((process.env[PROTECTED_CONFIG_ENVIRONMENT] ?? "").trim() !== "") {
      fail("preflight resolution refuses DEPLOYMENT_PROTECTED_CONFIG");
    }
    assertProductionResourcePrefix(config, PRODUCTION_RESOURCE_PREFIX);
    const values = {
      D1_DATABASE_ID: PREFLIGHT_D1_DATABASE_ID,
      KV_NAMESPACE_ID: PREFLIGHT_KV_NAMESPACE_ID,
    };
    validateIdentifiers(values);
    resolveEnvironmentConfig(config, values, repositoryRoot);
    applyTelemetryEnvironmentName(config, "production");
    disableNativeTraces(config);
  } else {
    const deployment = await loadEnvironmentDefinition(options.deployment_environment);
    assertProductionResourcePrefix(config, deployment.resourcePrefix);
    const protectedConfig = protectedEnvironmentValues();
    resolveEnvironmentConfig(config, protectedConfig.values, repositoryRoot);
    resolveProtectedValues(config, protectedConfig);
    assertNoRetiredStagingPrefix(config, "resolved configuration");
    assertNoPlaceholders(config.env, "resolved env");
    applyTelemetryEnvironmentName(config, deployment.telemetryEnvironmentName);
    disableNativeTraces(config);
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

main().catch((error) => {
  console.error(`configuration resolution failed: ${error.message}`);
  process.exitCode = 1;
});
