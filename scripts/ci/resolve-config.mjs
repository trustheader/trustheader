#!/usr/bin/env node
/* global console */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import ts from "typescript-compiler-api";

import { applyProtectedRoutes } from "./protected-routes.mjs";

const PROTECTED_CONFIG_ENVIRONMENT = "DEPLOYMENT_PROTECTED_CONFIG";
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
const TRACKED_RESOURCE_PREFIX = "sta-trustheader";
const TRACKED_COMPATIBILITY_ASSIGNMENTS = Object.freeze({
  ingestTelemetryServiceName: "dmarc-reporties-ingest",
  processorTelemetryServiceName: "dmarc-reporties-processor",
  analyticsDataset: "dmarc-reporties",
});
const PRODUCTION_COMPATIBILITY_ASSIGNMENTS = Object.freeze({
  ingestTelemetryServiceName: "prd-trustheader-ingest",
  processorTelemetryServiceName: "prd-trustheader-processor",
  analyticsDataset: "prd-trustheader",
});
const STAGING_STORE_OVERLAYS = Object.freeze([
  Object.freeze({
    worker: "ingest",
    binding: "OUT_OF_SCOPE_MAIL_FORWARD_TO_STORE",
    secretName: "OUT_OF_SCOPE_MAIL_FORWARD_TO",
    required: Object.freeze(["OUT_OF_SCOPE_MAIL_FORWARD_TO", "OTLP_EXPORT_AUTHORIZATION"]),
  }),
  Object.freeze({
    worker: "app",
    binding: "ACCESS_ADMIN_IDENTITIES_STORE",
    secretName: "ACCESS_ADMIN_IDENTITIES",
    required: Object.freeze(["OTLP_EXPORT_AUTHORIZATION"]),
  }),
  Object.freeze({
    worker: "mcp",
    binding: "MCP_AUTH_TOKEN_STORE",
    secretName: "MCP_AUTH_TOKEN",
    required: Object.freeze(["MCP_AUTH_TOKEN", "OTLP_EXPORT_AUTHORIZATION"]),
  }),
]);
const STAGING_REQUIRED_SECRET_ROLES = Object.freeze({
  ingest: Object.freeze(["OUT_OF_SCOPE_MAIL_FORWARD_TO", "OTLP_EXPORT_AUTHORIZATION"]),
  processor: Object.freeze(["OTLP_EXPORT_AUTHORIZATION"]),
  app: Object.freeze(["OTLP_EXPORT_AUTHORIZATION"]),
  report_auth_dns: Object.freeze(["OTLP_EXPORT_AUTHORIZATION"]),
  mcp: Object.freeze(["MCP_AUTH_TOKEN", "OTLP_EXPORT_AUTHORIZATION"]),
  public: Object.freeze(["OTLP_EXPORT_AUTHORIZATION"]),
});

function fail(message) {
  throw new Error(message);
}

function parseArguments(argumentsList) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (!["--input", "--output", "--deployment-environment"].includes(argument)) {
      fail("expected --input, --output, and --deployment-environment arguments");
    }
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for ${argument}`);
    options[argument.slice(2).replaceAll("-", "_")] = value;
    index += 1;
  }
  if (
    ![options.input, options.output, options.deployment_environment].every(
      (value) => typeof value === "string",
    )
  ) {
    fail("--input, --output, and --deployment-environment are required");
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
  const result = ts.parseConfigFileTextToJson(fileName, text);
  if (result.error !== undefined) {
    fail(
      `unable to parse tracked configuration: ${ts.flattenDiagnosticMessageText(result.error.messageText, " ")}`,
    );
  }
  if (result.config === undefined || typeof result.config !== "object")
    fail("tracked configuration must be a JSONC object");
  return result.config;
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

function arraysEqual(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function assertTrackedCompatibilityAssignments(config) {
  const ingest = requiredWorker(config, "ingest");
  const processor = requiredWorker(config, "processor");
  const app = requiredWorker(config, "app");
  const processorDataset = processor.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  const appDataset = app.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  if (
    ingest.vars?.TELEMETRY_SERVICE_NAME !==
      TRACKED_COMPATIBILITY_ASSIGNMENTS.ingestTelemetryServiceName ||
    processor.vars?.TELEMETRY_SERVICE_NAME !==
      TRACKED_COMPATIBILITY_ASSIGNMENTS.processorTelemetryServiceName ||
    processorDataset?.dataset !== TRACKED_COMPATIBILITY_ASSIGNMENTS.analyticsDataset ||
    appDataset?.dataset !== TRACKED_COMPATIBILITY_ASSIGNMENTS.analyticsDataset
  ) {
    fail("tracked compatibility assignments changed unexpectedly");
  }
}

function applyProductionCompatibilityAssignments(config) {
  const ingest = requiredWorker(config, "ingest");
  const processor = requiredWorker(config, "processor");
  const app = requiredWorker(config, "app");
  const processorDataset = processor.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  const appDataset = app.analytics_engine_datasets?.find(
    (dataset) => dataset?.binding === "ANALYTICS",
  );
  if (!processorDataset || !appDataset) fail("tracked configuration is missing Analytics bindings");
  if (!ingest.vars || typeof ingest.vars !== "object") fail("ingest Worker is missing vars");
  if (!processor.vars || typeof processor.vars !== "object")
    fail("processor Worker is missing vars");
  ingest.vars.TELEMETRY_SERVICE_NAME =
    PRODUCTION_COMPATIBILITY_ASSIGNMENTS.ingestTelemetryServiceName;
  processor.vars.TELEMETRY_SERVICE_NAME =
    PRODUCTION_COMPATIBILITY_ASSIGNMENTS.processorTelemetryServiceName;
  processorDataset.dataset = PRODUCTION_COMPATIBILITY_ASSIGNMENTS.analyticsDataset;
  appDataset.dataset = PRODUCTION_COMPATIBILITY_ASSIGNMENTS.analyticsDataset;
}

function applyStagingStoreOverlay(config) {
  const plans = [];
  for (const [workerName, required] of Object.entries(STAGING_REQUIRED_SECRET_ROLES)) {
    const worker = requiredWorker(config, workerName);
    const secrets = worker.secrets_store_secrets;
    const workerSecrets = requiredObject(worker.secrets, `staging ${workerName}.secrets`);
    if (!Array.isArray(secrets)) fail(`staging ${workerName}.secrets_store_secrets is required`);
    if (!arraysEqual(workerSecrets.required, required)) {
      fail(`staging ${workerName}.secrets.required does not match the frozen tracked list`);
    }
    if (secrets.some((secret) => secret?.binding === undefined)) {
      fail(`staging ${workerName}.secrets_store_secrets contains an invalid binding`);
    }
    const source = secrets.filter(
      (secret) => secret?.binding === "OTLP_EXPORT_AUTHORIZATION_STORE",
    );
    if (
      source.length !== 1 ||
      typeof source[0].store_id !== "string" ||
      source[0].store_id.trim() === ""
    ) {
      fail(`staging ${workerName} must have one OTLP_EXPORT_AUTHORIZATION_STORE source`);
    }
    plans.push({ workerName, worker, secrets, storeId: source[0].store_id });
  }
  for (const overlay of STAGING_STORE_OVERLAYS) {
    const plan = plans.find(({ workerName }) => workerName === overlay.worker);
    if (!plan) fail(`staging overlay worker ${overlay.worker} is not in the required roles`);
    if (plan.secrets.some((secret) => secret?.binding === overlay.binding)) {
      fail(`staging ${overlay.worker} already declares ${overlay.binding}`);
    }
  }
  for (const plan of plans) {
    const overlay = STAGING_STORE_OVERLAYS.find(({ worker }) => worker === plan.workerName);
    if (overlay) {
      plan.secrets.push({
        binding: overlay.binding,
        store_id: plan.storeId,
        secret_name: overlay.secretName,
      });
    }
    plan.worker.secrets = { ...plan.worker.secrets, required: [] };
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
  if (!["tracked-legacy", "protected-environment"].includes(configurationSource))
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

function legacyEnvironmentValues() {
  const values = {
    D1_DATABASE_ID: valueFromEnvironment("D1_DATABASE_ID"),
    KV_NAMESPACE_ID: valueFromEnvironment("KV_NAMESPACE_ID"),
  };
  validateIdentifiers(values);
  return values;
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

function protectedSecretName(values, workerName, binding, stagingSecretName) {
  const secretNames = requiredObject(values.identifiers.secretNames, "protected secretNames");
  const workerSecretNames = requiredObject(
    secretNames[workerName],
    `protected secretNames.${workerName}`,
  );
  const label = `protected secretNames.${workerName}.${binding}`;
  const secretName = requiredString(workerSecretNames[binding], label);
  const expectedSecretName = `PRODUCTION_${requiredString(
    stagingSecretName,
    `tracked secret name for ${workerName}.${binding}`,
  )}`;
  if (secretName !== expectedSecretName) fail(`${label} must equal ${expectedSecretName}`);
  return secretName;
}

function validateStagingSecretNames(config) {
  for (const [workerName, worker] of Object.entries(config.env)) {
    for (const secret of worker.secrets_store_secrets ?? []) {
      const secretName = requiredString(
        secret.secret_name,
        `staging ${workerName}.${secret.binding}`,
      );
      if (secretName.startsWith("PRODUCTION_"))
        fail(`staging ${workerName}.${secret.binding} must not use a production secret name`);
    }
  }
}

function protectedHostValue(values, group, workerName, variableName) {
  const workers = requiredObject(values.hostnames?.[group], `protected hostnames.${group}`);
  const worker = requiredObject(workers[workerName], `protected hostnames.${group}.${workerName}`);
  return requiredString(
    worker[variableName],
    `protected hostnames.${group}.${workerName}.${variableName}`,
  );
}

function prefixResourceNames(value, legacyPrefix, resourcePrefix) {
  if (Array.isArray(value)) {
    for (const item of value) prefixResourceNames(item, legacyPrefix, resourcePrefix);
  } else if (value !== null && typeof value === "object") {
    for (const [key, nestedValue] of Object.entries(value)) {
      if (typeof nestedValue === "string" && nestedValue.startsWith(legacyPrefix)) {
        value[key] = `${resourcePrefix}${nestedValue.slice(legacyPrefix.length)}`;
      } else {
        prefixResourceNames(nestedValue, legacyPrefix, resourcePrefix);
      }
    }
  }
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
    for (const [variableName, value] of Object.entries(worker.vars ?? {})) {
      if (typeof value === "string" && HOST_VARIABLE_NAMES.has(variableName)) {
        worker.vars[variableName] = protectedHostValue(
          protectedConfig,
          "vars",
          workerName,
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

  const deployment = await loadEnvironmentDefinition(options.deployment_environment);
  const config = parseJsonc(inputPath, await readFile(inputPath, "utf8"));
  assertTrackedCompatibilityAssignments(config);
  const protectedConfig =
    deployment.configurationSource === "protected-environment"
      ? protectedEnvironmentValues()
      : undefined;
  resolveEnvironmentConfig(
    config,
    protectedConfig?.values ?? legacyEnvironmentValues(),
    repositoryRoot,
  );
  if (protectedConfig !== undefined) {
    prefixResourceNames(config, TRACKED_RESOURCE_PREFIX, deployment.resourcePrefix);
    applyProductionCompatibilityAssignments(config);
    resolveProtectedValues(config, protectedConfig);
  } else {
    prefixResourceNames(config, TRACKED_RESOURCE_PREFIX, deployment.resourcePrefix);
    applyStagingStoreOverlay(config);
    validateStagingSecretNames(config);
  }
  applyTelemetryEnvironmentName(config, deployment.telemetryEnvironmentName);
  disableNativeTraces(config);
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
