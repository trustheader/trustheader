#!/usr/bin/env node

/* global console */

import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseJsonc as parseJsoncText } from "../shared/jsonc.mjs";

const WORKER_DEPLOY_ORDER = [
  "smtp_probe",
  "processor",
  "ingest",
  "report_auth_dns",
  "app",
  "public",
];
const PREFIX_PATTERN = /^[a-z](?:[a-z0-9-]{0,31}[a-z0-9])?$/;
const HOST_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const D1_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KV_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f-]{36})$/i;

function fail(message) {
  throw new Error(message);
}

function isLocalContainerImagePath(value) {
  return (
    path.isAbsolute(value) ||
    value.startsWith(".") ||
    /^Dockerfile(?:\..+)?$/u.test(path.basename(value))
  );
}

function parseArguments(argumentsList) {
  const options = { jurisdiction: null, output: null };
  const valueFlags = new Set([
    "--config",
    "--output",
    "--prefix",
    "--reporting-domain",
    "--application-host",
    "--admin-identities-file",
    "--public-host",
    "--jurisdiction",
  ]);
  for (let index = 0; index < argumentsList.length; index += 1) {
    const flag = argumentsList[index];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (!valueFlags.has(flag)) fail(`unknown argument: ${flag}`);
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for ${flag}`);
    options[flag.slice(2).replaceAll("-", "_")] = value;
    index += 1;
  }
  for (const name of [
    "config",
    "prefix",
    "reporting_domain",
    "application_host",
    "admin_identities_file",
    "public_host",
  ]) {
    if (typeof options[name] !== "string" || options[name].trim() === "") {
      fail(`--${name.replaceAll("_", "-")} is required`);
    }
    options[name] = options[name].trim();
  }
  options.prefix = options.prefix.toLowerCase();
  options.reporting_domain = options.reporting_domain.toLowerCase();
  options.application_host = options.application_host.toLowerCase();
  options.public_host = options.public_host.toLowerCase();
  if (typeof options.output === "string") options.output = options.output.trim();
  if (!PREFIX_PATTERN.test(options.prefix)) {
    fail("--prefix must be 1-33 lowercase letters, digits, or hyphens and start with a letter");
  }
  for (const name of ["reporting_domain", "application_host", "public_host"]) {
    if (!HOST_PATTERN.test(options[name])) fail(`--${name.replaceAll("_", "-")} is not a hostname`);
  }
  if (
    new Set([options.reporting_domain, options.application_host, options.public_host]).size !== 3
  ) {
    fail("reporting, application, and public hostnames must be distinct");
  }
  if (options.jurisdiction !== null) {
    options.jurisdiction = options.jurisdiction.trim().toLowerCase();
    if (options.jurisdiction !== "eu") {
      fail("--jurisdiction currently accepts only eu; omit it for the normal global placement");
    }
  }
  return options;
}

function usage() {
  return `Usage:
  just bootstrap \\
    --config <private-wrangler.jsonc> \\
    --prefix <instance-prefix> \\
    --reporting-domain <reporting-domain> \\
    --application-host <app-host> \\
    --admin-identities-file <private-mode-0600-file> \\
    --public-host <public-host> \\
    [--jurisdiction eu] [--output <ephemeral-config.json>]

The command validates the repository, discovers or creates D1, R2, KV, and Queue resources,
renders an ephemeral resolved configuration, applies migrations, and deploys all six core Workers.
The administrator source must be a mode-0600 private file containing a nonempty comma-separated list;
the command uses it only to create an ephemeral app secrets file. It never writes the input configuration.
Re-run the same command after any failure.`;
}

function parseJsonc(fileName, source) {
  let parsed;
  try {
    parsed = parseJsoncText(source, fileName);
  } catch (error) {
    fail(`unable to parse configuration: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("configuration must contain a JSONC object");
  }
  return parsed;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function requireEnvironments(config) {
  if (config.env === null || typeof config.env !== "object") fail("configuration must define env");
  for (const name of WORKER_DEPLOY_ORDER) {
    if (config.env[name] === null || typeof config.env[name] !== "object") {
      fail(`configuration is missing env.${name}`);
    }
  }
}

// App needs the processor's TenantCoordinator before it can expose the detector.
async function stageProcessorConfig(config, directory) {
  const services = asArray(config.env.processor.services);
  const retained = services.filter((service) => service?.binding !== "PENDING_CHANGE_DETECTOR");
  if (retained.length === services.length) return null;
  const staged = structuredClone(config);
  if (retained.length === 0) delete staged.env.processor.services;
  else staged.env.processor.services = retained;
  const fileName = path.join(directory, "processor.json");
  await writeFile(fileName, JSON.stringify(staged), { mode: 0o600, flag: "wx" });
  return fileName;
}

function setAbsolutePath(environment, key, configDirectory) {
  if (typeof environment[key] === "string" && !path.isAbsolute(environment[key])) {
    environment[key] = path.resolve(configDirectory, environment[key]);
  }
}

function stableNamespace(prefix, ordinal) {
  let hash = 2_166_136_261;
  for (const character of prefix) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return `${hash}${ordinal}`;
}

function resolvedConfiguration(config, options, identifiers) {
  requireEnvironments(config);
  const configDirectory = path.dirname(path.resolve(options.config));
  const names = {
    database: options.prefix,
    archive: `${options.prefix}-archive`,
    reference: `${options.prefix}-reference-data`,
    ingestQueue: `${options.prefix}-ingest`,
    dlq: `${options.prefix}-ingest-dlq`,
    cache: `${options.prefix}-cache`,
    processor: `${options.prefix}-processor`,
    reportAuth: `${options.prefix}-report-authorization-dns`,
  };
  const workerNames = {
    ingest: `${options.prefix}-ingest`,
    processor: names.processor,
    report_auth_dns: names.reportAuth,
    smtp_probe: `${options.prefix}-smtp-probe`,
    app: `${options.prefix}-app`,
    public: `${options.prefix}-public`,
  };

  for (const [environmentName, environment] of Object.entries(config.env)) {
    if (environment === null || typeof environment !== "object") continue;
    if (workerNames[environmentName] !== undefined) environment.name = workerNames[environmentName];
    setAbsolutePath(environment, "main", configDirectory);
    if (
      typeof environment.assets?.directory === "string" &&
      !path.isAbsolute(environment.assets.directory)
    ) {
      environment.assets.directory = path.resolve(configDirectory, environment.assets.directory);
    }
    for (const container of asArray(environment.containers)) {
      if (
        typeof container.image === "string" &&
        isLocalContainerImagePath(container.image) &&
        !path.isAbsolute(container.image)
      ) {
        container.image = path.resolve(configDirectory, container.image);
      }
    }
    delete environment.secrets_store_secrets;
    delete environment.send_email;
    if (environment.secrets?.required !== undefined) delete environment.secrets.required;
    if (environment.secrets !== undefined && Object.keys(environment.secrets).length === 0) {
      delete environment.secrets;
    }
    for (const signal of ["logs", "traces"]) {
      if (environment.observability?.[signal] !== undefined) {
        delete environment.observability[signal].destinations;
      }
    }
    for (const binding of asArray(environment.d1_databases)) {
      if (binding?.binding !== "DB") continue;
      binding.database_name = names.database;
      binding.database_id = identifiers.d1;
      if (typeof binding.migrations_dir === "string" && !path.isAbsolute(binding.migrations_dir)) {
        binding.migrations_dir = path.resolve(configDirectory, binding.migrations_dir);
      }
    }
    for (const binding of asArray(environment.r2_buckets)) {
      if (binding?.binding === "ARCHIVE") binding.bucket_name = names.archive;
      if (binding?.binding === "REFERENCE_DATA") binding.bucket_name = names.reference;
      if (options.jurisdiction === null) delete binding.jurisdiction;
      else binding.jurisdiction = options.jurisdiction;
    }
    for (const binding of asArray(environment.kv_namespaces)) {
      if (binding?.binding === "CACHE") binding.id = identifiers.kv;
    }
    for (const producer of asArray(environment.queues?.producers)) {
      if (producer?.binding === "INGEST_QUEUE") producer.queue = names.ingestQueue;
      if (producer?.binding === "INGEST_DLQ") producer.queue = names.dlq;
    }
    for (const consumer of asArray(environment.queues?.consumers)) {
      if (consumer?.queue?.includes("dlq")) consumer.queue = names.dlq;
      else consumer.queue = names.ingestQueue;
      if (consumer?.dead_letter_queue !== undefined) consumer.dead_letter_queue = names.dlq;
    }
    for (const binding of asArray(environment.durable_objects?.bindings)) {
      if (binding?.name === "TENANT_COORDINATOR" && binding.script_name !== undefined) {
        binding.script_name = names.processor;
      }
    }
    for (const service of asArray(environment.services)) {
      if (service?.binding === "REPORT_AUTH_DNS") service.service = names.reportAuth;
    }
    for (const dataset of asArray(environment.analytics_engine_datasets)) {
      if (dataset?.binding === "ANALYTICS") dataset.dataset = options.prefix;
    }
    asArray(environment.ratelimits).forEach((binding, index) => {
      binding.namespace_id = stableNamespace(`${options.prefix}-${environmentName}`, index + 1);
    });
    if (environment.vars !== null && typeof environment.vars === "object") {
      if ("REPORTING_DOMAIN" in environment.vars) {
        environment.vars.REPORTING_DOMAIN = options.reporting_domain;
      }
      if ("NOTIFICATION_FROM_ADDRESS" in environment.vars) {
        environment.vars.NOTIFICATION_FROM_ADDRESS = `alerts@${options.reporting_domain}`;
      }
      if ("APPLICATION_BASE_URL" in environment.vars) {
        environment.vars.APPLICATION_BASE_URL = `https://${options.application_host}`;
      }
      if (environmentName === "ingest") {
        environment.vars.OUT_OF_SCOPE_MAIL_DISPOSITION = "reject";
      }
    }
  }
  for (const service of asArray(config.env.processor.services)) {
    if (service?.binding === "PENDING_CHANGE_DETECTOR") service.service = workerNames.app;
  }
  delete config.env.app.routes;
  delete config.env.public.routes;
  return { config, names };
}

async function readAdministratorIdentities(fileName) {
  const metadata = await stat(fileName);
  if (!metadata.isFile() || (metadata.mode & 0o777) !== 0o600) {
    fail("--admin-identities-file must name a mode-0600 regular file");
  }
  const identities = (await readFile(fileName, "utf8"))
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    identities.length === 0 ||
    new Set(identities).size !== identities.length ||
    identities.some((identity) => identity.length > 320 || containsControlCharacter(identity))
  ) {
    fail("--admin-identities-file must contain distinct valid identity keys");
  }
  return identities.join(",");
}

function containsControlCharacter(value) {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

async function writeAppSecretsFile(prefix, administratorIdentities) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `${prefix}-bootstrap-secrets-`));
  const fileName = path.join(directory, "app-secrets.json");
  try {
    await writeFile(
      fileName,
      `${JSON.stringify({ ACCESS_ADMIN_IDENTITIES: administratorIdentities })}\n`,
      { mode: 0o600, flag: "wx" },
    );
    await chmod(fileName, 0o600);
  } catch (error) {
    await rm(directory, { force: true, recursive: true });
    throw error;
  }
  return { directory, fileName };
}

async function defaultRunCommand(command, args, { quiet = false } = {}) {
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(scriptDirectory, "../..");
  const executable =
    command === "wrangler" ? path.join(repositoryRoot, "node_modules/.bin/wrangler") : command;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: repositoryRoot, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!quiet) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (!quiet) process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const error = new Error(`${command} ${args.join(" ")} exited ${code}`);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      }
    });
  });
}

function parseJsonOutput(output, description) {
  try {
    const parsed = JSON.parse(output.trim());
    if (!Array.isArray(parsed)) fail(`${description} did not return a JSON array`);
    return parsed;
  } catch (error) {
    fail(`unable to parse ${description}: ${error.message}`);
  }
}

function containsExactName(output, name) {
  return output
    .split(/\r?\n/u)
    .flatMap((line) => line.split(/[\s│|]+/u))
    .map((token) => token.replace(/^["'`]+|["'`,]+$/gu, ""))
    .includes(name);
}

async function ensureD1(options, runCommand, write) {
  const list = async () => {
    const result = await runCommand(
      "wrangler",
      ["d1", "list", "--json", "--config", options.config],
      { quiet: true },
    );
    return parseJsonOutput(result.stdout, "D1 database list");
  };
  let database = (await list()).find((item) => item?.name === options.prefix);
  if (database === undefined) {
    write(`Creating D1 database ${options.prefix}`);
    const args = ["d1", "create", options.prefix, "--config", options.config];
    if (options.jurisdiction !== null) args.push("--jurisdiction", options.jurisdiction);
    await runCommand("wrangler", args);
    database = (await list()).find((item) => item?.name === options.prefix);
  } else write(`Reusing D1 database ${options.prefix}`);
  const id = database?.uuid ?? database?.id;
  if (typeof id !== "string" || !D1_ID_PATTERN.test(id)) {
    fail(`D1 database ${options.prefix} did not expose a valid identifier`);
  }
  if (options.jurisdiction !== null && database.jurisdiction !== options.jurisdiction) {
    fail(
      `D1 database ${options.prefix} already exists outside jurisdiction ${options.jurisdiction}; jurisdiction cannot be retrofitted`,
    );
  }
  return id;
}

async function ensureKv(options, runCommand, write) {
  const title = `${options.prefix}-cache`;
  const list = async () => {
    const result = await runCommand(
      "wrangler",
      ["kv", "namespace", "list", "--config", options.config],
      { quiet: true },
    );
    return parseJsonOutput(result.stdout, "KV namespace list");
  };
  let namespace = (await list()).find((item) => item?.title === title);
  if (namespace === undefined) {
    write(`Creating KV namespace ${title}`);
    await runCommand("wrangler", ["kv", "namespace", "create", title, "--config", options.config]);
    namespace = (await list()).find((item) => item?.title === title);
  } else write(`Reusing KV namespace ${title}`);
  if (typeof namespace?.id !== "string" || !KV_ID_PATTERN.test(namespace.id)) {
    fail(`KV namespace ${title} did not expose a valid identifier`);
  }
  return namespace.id;
}

function duplicateErrorFor(error, name) {
  const detail = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`;
  return detail.includes(name) && /already exists|already been taken|duplicate/iu.test(detail);
}

async function ensureNamedResource({
  kind,
  name,
  listArgs,
  createArgs,
  acceptVerifiedDuplicate,
  options,
  runCommand,
  write,
}) {
  const listed = await runCommand("wrangler", [...listArgs, "--config", options.config], {
    quiet: true,
  });
  if (containsExactName(listed.stdout, name)) {
    write(`Reusing ${kind} ${name}`);
    return;
  }
  write(`Creating ${kind} ${name}`);
  try {
    await runCommand("wrangler", [...createArgs, "--config", options.config]);
  } catch (error) {
    if (!acceptVerifiedDuplicate || !duplicateErrorFor(error, name)) throw error;
    write(`Reusing ${kind} ${name} after Wrangler confirmed it already exists`);
  }
}

async function ensureQueue(options, name, runCommand, write) {
  try {
    await runCommand("wrangler", ["queues", "info", name, "--config", options.config], {
      quiet: true,
    });
    write(`Reusing Queue ${name}`);
    return;
  } catch (error) {
    const detail = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`;
    if (!detail.includes(`Queue "${name}" does not exist`)) throw error;
  }
  write(`Creating Queue ${name}`);
  await runCommand("wrangler", ["queues", "create", name, "--config", options.config]);
}

async function ensureResources(options, runCommand, write) {
  const d1 = await ensureD1(options, runCommand, write);
  const r2ListArgs = ["r2", "bucket", "list"];
  if (options.jurisdiction !== null) r2ListArgs.push("--jurisdiction", options.jurisdiction);
  for (const suffix of ["archive", "reference-data"]) {
    const name = `${options.prefix}-${suffix}`;
    const createArgs = ["r2", "bucket", "create", name];
    if (options.jurisdiction !== null) createArgs.push("--jurisdiction", options.jurisdiction);
    await ensureNamedResource({
      kind: "R2 bucket",
      name,
      listArgs: r2ListArgs,
      createArgs,
      acceptVerifiedDuplicate: options.jurisdiction === null,
      options,
      runCommand,
      write,
    });
  }
  const kv = await ensureKv(options, runCommand, write);
  for (const suffix of ["ingest", "ingest-dlq"]) {
    const name = `${options.prefix}-${suffix}`;
    await ensureQueue(options, name, runCommand, write);
  }
  return { d1, kv };
}

function manualSteps(options, outputPath) {
  const jurisdiction =
    options.jurisdiction === "eu"
      ? "D1 and R2 were created with EU jurisdiction. This is storage-layer only: KV and Worker compute are not covered, and this release's existing getByName Durable Object path is not EU-pinned."
      : "No storage jurisdiction was requested. Jurisdiction cannot be retrofitted; create replacement resources if this choice changes.";
  return `
Bootstrap completed. Resolved configuration: ${outputPath}

Manual steps still required:
1. Access secrets: the configured administrator source is already installed on app. Set ACCESS_TEAM_DOMAIN and ACCESS_POLICY_AUD on app; REPORT_AUTH_DNS_TOKEN and REPORT_AUTH_ZONE_ID on report_auth_dns; configure notification/webhook secrets only if those channels are enabled.
2. Access policy and roles: create and test an allow policy for ${options.application_host}. Keep in-code JWT verification enabled and do not cover the public Worker. Authenticate as the configured administrator, then use the product roles route to grant automation its role and read the result back.
3. Email Routing: onboard ${options.reporting_domain}, route its catch-all to ${options.prefix}-ingest, and add exact human-address rules first if the zone also receives personal mail.
4. DNS/custom hostnames: attach ${options.application_host} only to the authenticated app Worker and ${options.public_host} only to the anonymous public Worker, then confirm valid certificates. Bootstrap deliberately creates no DNS records.
5. Outbound email and telemetry: the bootstrap intentionally removes account-specific send_email, Secrets Store, and OTLP destination bindings from the ephemeral config. Add deployment-specific bindings in your private config and redeploy when ready.
6. Live proof: add a monitored domain, publish the generated DMARC records, and run the guide's synthetic ingest plus anonymous public-boundary checks.

Jurisdiction boundary: ${jurisdiction}

Keep the resolved configuration private. Re-running the command discovers the same resources, reapplies only pending migrations, and redeploys safely.`;
}

export async function runBootstrap(argumentsList, dependencies = {}) {
  const options = parseArguments(argumentsList);
  const write = dependencies.write ?? ((line) => console.log(line));
  const runCommand = dependencies.runCommand ?? defaultRunCommand;
  if (options.help) {
    write(usage());
    return;
  }
  options.config = path.resolve(options.config);
  options.admin_identities_file = path.resolve(options.admin_identities_file);
  await access(options.config);
  const administratorIdentities = await readAdministratorIdentities(options.admin_identities_file);
  const appSecrets = await writeAppSecretsFile(options.prefix, administratorIdentities);
  try {
    write("Running the repository gate before creating remote resources");
    await runCommand("npm", ["run", "gate"]);
    const identifiers = await ensureResources(options, runCommand, write);
    const source = await readFile(options.config, "utf8");
    const { config } = resolvedConfiguration(
      parseJsonc(options.config, source),
      options,
      identifiers,
    );
    let outputPath;
    if (options.output === null) {
      const directory = await mkdtemp(path.join(os.tmpdir(), `${options.prefix}-bootstrap-`));
      outputPath = path.join(directory, "wrangler.resolved.json");
    } else {
      outputPath = path.resolve(options.output);
      await mkdir(path.dirname(outputPath), { recursive: true });
    }
    await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(outputPath, 0o600);

    for (const environment of WORKER_DEPLOY_ORDER) {
      await runCommand("wrangler", [
        "deploy",
        "--dry-run",
        "--config",
        outputPath,
        "--env",
        environment,
      ]);
    }
    const stagedProcessor = await stageProcessorConfig(config, appSecrets.directory);
    if (stagedProcessor) {
      await runCommand("wrangler", [
        "deploy",
        "--dry-run",
        "--config",
        stagedProcessor,
        "--env",
        "processor",
      ]);
    }
    await runCommand("wrangler", [
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--config",
      outputPath,
      "--env",
      "processor",
    ]);
    for (const environment of WORKER_DEPLOY_ORDER) {
      const argumentsForEnvironment = ["deploy", "--config", outputPath, "--env", environment];
      if (environment === "app") {
        argumentsForEnvironment.push("--secrets-file", appSecrets.fileName);
      }
      if (environment === "processor" && stagedProcessor) {
        await runCommand("wrangler", ["deploy", "--config", stagedProcessor, "--env", "processor"]);
        continue;
      }
      await runCommand("wrangler", argumentsForEnvironment);
      if (environment === "app" && stagedProcessor) {
        await runCommand("wrangler", ["deploy", "--config", outputPath, "--env", "processor"]);
      }
    }
    write(manualSteps(options, outputPath));
  } finally {
    await rm(appSecrets.directory, { force: true, recursive: true });
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  runBootstrap(process.argv.slice(2)).catch((error) => {
    console.error(`bootstrap failed: ${error.message}`);
    console.error(
      "Fix the reported cause and re-run the same command; created resources do not need cleanup.",
    );
    process.exitCode = 1;
  });
}
