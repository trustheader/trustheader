#!/usr/bin/env node
/* global console */

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import ts from "typescript-compiler-api";

import { validateProtectedRoutes } from "./protected-routes.mjs";

const WORKER_ENVIRONMENTS = [
  "smtp_probe",
  "ingest",
  "processor",
  "app",
  "report_auth_dns",
  "mcp",
  "public",
  "relay_control",
  "relay",
];
const RETIRED_STAGING_PREFIX = "sta-trustheader";
const PRODUCTION_PREFIX = "prd-trustheader";
const PRODUCTION_COMPATIBILITY_ASSIGNMENTS = Object.freeze({
  processorAnalyticsDataset: "prd-trustheader",
  appAnalyticsDataset: "prd-trustheader",
  ingestTelemetryServiceName: "prd-trustheader-ingest",
  processorTelemetryServiceName: "prd-trustheader-processor",
});
const REMOVED_OPTIONAL_SECRET = "OTLP_EXPORT_AUTHORIZATION";
const REMOVED_FORWARD_SECRET = "OUT_OF_SCOPE_MAIL_FORWARD_TO";
const APP_SECRET = "ACCESS_ADMIN_IDENTITIES";
const MCP_SECRET = "MCP_AUTH_TOKEN";

function fail(message) {
  throw new Error(message);
}

function object(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value;
}

function exactKeys(value, expected, label) {
  const actual = Object.keys(object(value, label)).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    fail(`${label} must contain exactly the frozen keys`);
  }
}

function parseJson(text, label) {
  try {
    return object(JSON.parse(text), label);
  } catch {
    fail(`${label} is invalid JSON`);
  }
}

function parseJsonc(fileName, text) {
  const result = ts.parseConfigFileTextToJson(fileName, text);
  if (result.error !== undefined || result.config === undefined) {
    fail("tracked configuration is invalid JSONC");
  }
  return object(result.config, "tracked configuration");
}

function assertNoRetiredPrefix(value, label) {
  if (typeof value === "string") {
    if (value.includes(RETIRED_STAGING_PREFIX)) {
      fail(`${label} contains retired staging resource prefix ${RETIRED_STAGING_PREFIX}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoRetiredPrefix(value[index], `${label}[${index}]`);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      assertNoRetiredPrefix(nested, `${label}.${key}`);
    }
  }
}

function assertPrefixResolution(tracked, resolved, label = "configuration") {
  if (typeof tracked === "string") {
    if (tracked.includes(RETIRED_STAGING_PREFIX)) {
      fail(`${label} contains retired staging resource prefix ${RETIRED_STAGING_PREFIX}`);
    }
    if (tracked.startsWith(PRODUCTION_PREFIX) && resolved !== tracked) {
      fail(`${label} does not use the frozen production resource prefix`);
    }
    return;
  }
  if (Array.isArray(tracked)) {
    if (!Array.isArray(resolved)) return;
    for (let index = 0; index < tracked.length; index += 1) {
      assertPrefixResolution(tracked[index], resolved[index], `${label}[${index}]`);
    }
    return;
  }
  if (tracked === null || typeof tracked !== "object") return;
  if (resolved === null || typeof resolved !== "object") return;
  for (const [key, value] of Object.entries(tracked)) {
    assertPrefixResolution(value, resolved[key], `${label}.${key}`);
  }
}

function validateSecretMap(tracked, resolved, protectedConfig) {
  const trackedWorkers = object(tracked.env, "tracked Worker environments");
  const resolvedWorkers = object(resolved.env, "resolved Worker environments");
  const secretNames = object(
    object(object(protectedConfig, "protected configuration").identifiers, "protected identifiers")
      .secretNames,
    "protected secretNames",
  );
  const expectedWorkers = WORKER_ENVIRONMENTS.filter(
    (workerName) => (trackedWorkers[workerName].secrets_store_secrets ?? []).length > 0,
  );
  exactKeys(secretNames, expectedWorkers, "protected secretNames");

  let occurrences = 0;
  const distinctNames = new Set();
  for (const workerName of expectedWorkers) {
    const trackedSecrets = trackedWorkers[workerName].secrets_store_secrets ?? [];
    const resolvedSecrets = resolvedWorkers[workerName].secrets_store_secrets ?? [];
    const expectedBindings = trackedSecrets.map((secret) => secret.binding);
    exactKeys(secretNames[workerName], expectedBindings, `protected secretNames.${workerName}`);
    if (resolvedSecrets.length !== trackedSecrets.length) {
      fail(`${workerName} must retain every frozen Secrets Store binding occurrence`);
    }
    for (const [index, trackedSecret] of trackedSecrets.entries()) {
      const expectedName = `PRODUCTION_${trackedSecret.secret_name}`;
      if (secretNames[workerName][trackedSecret.binding] !== expectedName) {
        fail(`protected secretNames.${workerName}.${trackedSecret.binding} is mismatched`);
      }
      const resolvedSecret = resolvedSecrets[index];
      if (
        resolvedSecret?.binding !== trackedSecret.binding ||
        resolvedSecret?.secret_name !== expectedName
      ) {
        fail(`${workerName}.${trackedSecret.binding} resolved to the wrong secret binding`);
      }
      occurrences += 1;
      distinctNames.add(expectedName);
    }
  }
  if (occurrences !== 20 || distinctNames.size !== 11) {
    fail("production requires exactly twenty secret binding occurrences and eleven stored names");
  }
  return { distinctSecretNames: distinctNames.size, secretBindingOccurrences: occurrences };
}

function validateWorkerShape(tracked, resolved) {
  assertNoRetiredPrefix(tracked, "tracked configuration");
  assertNoRetiredPrefix(resolved, "resolved configuration");
  exactKeys(tracked.env, WORKER_ENVIRONMENTS, "tracked Worker environments");
  exactKeys(resolved.env, WORKER_ENVIRONMENTS, "resolved Worker environments");
  for (const workerName of WORKER_ENVIRONMENTS) {
    const trackedName = tracked.env[workerName].name;
    const resolvedName = resolved.env[workerName].name;
    if (
      typeof trackedName !== "string" ||
      !trackedName.startsWith(PRODUCTION_PREFIX) ||
      resolvedName !== trackedName
    ) {
      fail(`${workerName} does not use the frozen production resource prefix`);
    }
  }
  const workflows = resolved.env.app.workflows ?? [];
  const pending = workflows.filter((workflow) => workflow.binding === "PENDING_CHANGES_WORKFLOW");
  if (
    pending.length !== 1 ||
    pending[0].name !== `${PRODUCTION_PREFIX}-pending-changes` ||
    pending[0].class_name !== "PendingChangeWorkflow"
  ) {
    fail("pending-changes must remain the prefixed Workflow binding, not a Worker environment");
  }
}

function compatibilityValues(config, label) {
  const workers = object(config.env, `${label} Worker environments`);
  const ingest = object(workers.ingest, `${label} ingest Worker`);
  const processor = object(workers.processor, `${label} processor Worker`);
  const app = object(workers.app, `${label} app Worker`);
  const processorDatasets = processor.analytics_engine_datasets;
  const appDatasets = app.analytics_engine_datasets;
  const processorDataset = Array.isArray(processorDatasets)
    ? processorDatasets.find((dataset) => dataset?.binding === "ANALYTICS")
    : undefined;
  const appDataset = Array.isArray(appDatasets)
    ? appDatasets.find((dataset) => dataset?.binding === "ANALYTICS")
    : undefined;
  if (
    typeof ingest.vars?.TELEMETRY_SERVICE_NAME !== "string" ||
    typeof processor.vars?.TELEMETRY_SERVICE_NAME !== "string" ||
    typeof processorDataset?.dataset !== "string" ||
    typeof appDataset?.dataset !== "string"
  ) {
    fail(`${label} compatibility assignments are incomplete`);
  }
  return {
    processorAnalyticsDataset: processorDataset.dataset,
    appAnalyticsDataset: appDataset.dataset,
    ingestTelemetryServiceName: ingest.vars.TELEMETRY_SERVICE_NAME,
    processorTelemetryServiceName: processor.vars.TELEMETRY_SERVICE_NAME,
  };
}

function validateCompatibilityAssignments(tracked, resolved) {
  const trackedValues = compatibilityValues(tracked, "tracked");
  const resolvedValues = compatibilityValues(resolved, "resolved");
  for (const [key, expected] of Object.entries(PRODUCTION_COMPATIBILITY_ASSIGNMENTS)) {
    if (trackedValues[key] !== expected) {
      fail(`tracked ${key} compatibility assignment is not production-compatible`);
    }
    if (resolvedValues[key] !== expected) {
      fail(`resolved ${key} compatibility assignment is not production-compatible`);
    }
  }
}

function preparePlainSecrets(production) {
  for (const workerName of WORKER_ENVIRONMENTS) {
    const worker = production.env[workerName];
    const required = [...(worker.secrets?.required ?? [])];
    for (const secretName of required) {
      const allowed =
        secretName === REMOVED_OPTIONAL_SECRET ||
        (workerName === "ingest" && secretName === REMOVED_FORWARD_SECRET) ||
        (workerName === "app" && secretName === APP_SECRET) ||
        (workerName === "mcp" && secretName === MCP_SECRET);
      if (!allowed) {
        fail(`${workerName} declares an unassigned plain Worker secret ${secretName}`);
      }
    }
    worker.secrets = {
      ...(worker.secrets ?? {}),
      required: workerName === "app" ? [APP_SECRET] : workerName === "mcp" ? [MCP_SECRET] : [],
    };
  }

  const ingest = production.env.ingest;
  ingest.vars.OUT_OF_SCOPE_MAIL_DISPOSITION = "reject";
  delete ingest.vars.OUT_OF_SCOPE_MAIL_FORWARD_TO;
  if (
    ingest.vars.OUT_OF_SCOPE_MAIL_DISPOSITION !== "reject" ||
    ingest.secrets.required.includes(REMOVED_FORWARD_SECRET)
  ) {
    fail("production ingest must reject out-of-scope mail before archive or queue work");
  }
}

function validateExposureBoundary(production) {
  const app = production.env.app;
  if (app.workers_dev !== false || app.preview_urls !== false) {
    fail("authenticated app workers_dev and preview_urls must be disabled");
  }
  const appRoutes = (app.routes ?? []).map((route) => route.pattern);
  const publicRoutes = (production.env.public.routes ?? []).map((route) => route.pattern);
  const relay = production.env.relay;
  const control = production.env.relay_control;
  const relayRoutes = (relay.routes ?? []).map((route) => route.pattern);
  if (
    appRoutes.length === 0 ||
    publicRoutes.length === 0 ||
    relayRoutes.length !== 1 ||
    appRoutes.some((route) => publicRoutes.includes(route) || relayRoutes.includes(route)) ||
    publicRoutes.some((route) => relayRoutes.includes(route))
  ) {
    fail("authenticated, public and relay Worker routes must remain disjoint");
  }
  if (
    relay.workers_dev !== false ||
    relay.preview_urls !== false ||
    relay.routes[0].custom_domain !== true ||
    (relay.d1_databases ?? []).length !== 0 ||
    relay.send_email?.length !== 1 ||
    relay.send_email[0].name !== "EMAIL" ||
    relay.services?.length !== 1 ||
    relay.services[0].binding !== "RELAY_CONTROL" ||
    relay.services[0].service !== control.name ||
    typeof relay.vars?.RELAY_FROM_ADDRESS !== "string" ||
    !/^[^@\s]+@[^@\s]+$/u.test(relay.vars.RELAY_FROM_ADDRESS) ||
    control.workers_dev !== false ||
    control.preview_urls !== false ||
    (control.routes ?? []).length !== 0 ||
    (control.send_email ?? []).length !== 0 ||
    control.d1_databases?.length !== 1 ||
    control.d1_databases[0].binding !== "DB" ||
    (relay.secrets_store_secrets ?? []).length !== 0 ||
    (control.secrets_store_secrets ?? []).length !== 0
  ) {
    fail("relay and route-less relay control must retain separate capabilities");
  }

  const smtpProbe = production.env.smtp_probe;
  const smtpContainers = smtpProbe.containers ?? [];
  const smtpDurableObjects = smtpProbe.durable_objects?.bindings ?? [];
  if (
    smtpProbe.workers_dev !== false ||
    smtpProbe.preview_urls !== false ||
    (smtpProbe.routes ?? []).length !== 0 ||
    (smtpProbe.services ?? []).length !== 0 ||
    smtpContainers.length !== 1 ||
    smtpContainers[0].class_name !== "SmtpProbeContainer" ||
    smtpContainers[0].max_instances !== 1 ||
    smtpDurableObjects.length !== 1 ||
    smtpDurableObjects[0].name !== "SMTP_PROBE_CONTAINER" ||
    smtpDurableObjects[0].class_name !== "SmtpProbeContainer"
  ) {
    fail("SMTP probe must remain a route-less singleton Container service");
  }

  const mcp = production.env.mcp;
  if (
    mcp.workers_dev !== true ||
    mcp.preview_urls !== false ||
    mcp.route !== undefined ||
    (mcp.routes !== undefined && (!Array.isArray(mcp.routes) || mcp.routes.length !== 0)) ||
    (mcp.custom_domains !== undefined &&
      (!Array.isArray(mcp.custom_domains) || mcp.custom_domains.length !== 0))
  ) {
    fail(
      "MCP Worker must remain exposed only on workers.dev with preview URLs and routes disabled",
    );
  }
}

/** Prepare the final and no-exposure Durable Object bootstrap configurations. */
export function prepareProductionConfigs({ tracked, resolved, protectedConfig }) {
  validateWorkerShape(tracked, resolved);
  validateCompatibilityAssignments(tracked, resolved);
  assertPrefixResolution(tracked, resolved);
  const secretSummary = validateSecretMap(tracked, resolved, protectedConfig);
  const production = structuredClone(resolved);
  validateProtectedRoutes(production, protectedConfig, tracked);
  preparePlainSecrets(production);
  validateExposureBoundary(production);

  const bootstrap = structuredClone(production);
  for (const worker of Object.values(bootstrap.env)) {
    worker.workers_dev = false;
    worker.preview_urls = false;
    delete worker.routes;
    delete worker.triggers;
  }
  return {
    bootstrap,
    production,
    summary: { ...secretSummary, workerCount: WORKER_ENVIRONMENTS.length },
  };
}

function parseArguments(argumentsList) {
  const allowed = new Set(["--tracked", "--resolved", "--output", "--bootstrap-output"]);
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 2) {
    const argument = argumentsList[index];
    const value = argumentsList[index + 1];
    if (!allowed.has(argument) || value === undefined || value.startsWith("--")) {
      fail("invalid production configuration preparation arguments");
    }
    const key = argument.slice(2).replaceAll("-", "_");
    if (options[key] !== undefined) fail(`${argument} must be declared exactly once`);
    options[key] = value;
  }
  for (const argument of allowed) {
    const key = argument.slice(2).replaceAll("-", "_");
    if (options[key] === undefined) fail(`${argument} is required`);
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const trackedPath = path.resolve(options.tracked);
  const resolvedPath = path.resolve(options.resolved);
  const protectedConfig = parseJson(
    process.env.DEPLOYMENT_PROTECTED_CONFIG ?? "",
    "protected deployment configuration",
  );
  const prepared = prepareProductionConfigs({
    protectedConfig,
    resolved: parseJson(await readFile(resolvedPath, "utf8"), "resolved configuration"),
    tracked: parseJsonc(trackedPath, await readFile(trackedPath, "utf8")),
  });
  const outputPath = path.resolve(options.output);
  const bootstrapOutputPath = path.resolve(options.bootstrap_output);
  const runnerTemp = process.env.RUNNER_TEMP;
  if (typeof runnerTemp !== "string" || !path.isAbsolute(runnerTemp)) {
    fail("RUNNER_TEMP must be an absolute path");
  }
  const runnerTempPath = path.resolve(runnerTemp);
  if (
    path.dirname(resolvedPath) !== runnerTempPath ||
    path.dirname(outputPath) !== runnerTempPath ||
    path.dirname(bootstrapOutputPath) !== runnerTempPath ||
    new Set([resolvedPath, outputPath, bootstrapOutputPath]).size !== 3
  ) {
    fail("resolved and prepared configurations must be separate direct children of RUNNER_TEMP");
  }
  try {
    await writeFile(outputPath, `${JSON.stringify(prepared.production, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await writeFile(bootstrapOutputPath, `${JSON.stringify(prepared.bootstrap, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    await Promise.all([rm(outputPath, { force: true }), rm(bootstrapOutputPath, { force: true })]);
    throw error;
  }
  console.log(
    `Production configuration prepared: ${prepared.summary.workerCount} Workers, ${prepared.summary.secretBindingOccurrences} secret bindings, ${prepared.summary.distinctSecretNames} stored names.`,
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
