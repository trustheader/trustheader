#!/usr/bin/env node
/* global console */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import ts from "typescript";

const REQUIRED_ENVIRONMENT = ["D1_DATABASE_ID", "KV_NAMESPACE_ID"];
const d1DatabaseIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const kvNamespaceIdPattern =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const dnsLabelPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

function fail(message) {
  throw new Error(message);
}

function parseArguments(argumentsList) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument !== "--input" && argument !== "--output") {
      fail("expected --input and --output arguments");
    }
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) {
      fail(`missing value for ${argument}`);
    }
    options[argument.slice(2)] = value;
    index += 1;
  }
  if (typeof options.input !== "string" || typeof options.output !== "string") {
    fail("both --input and --output are required");
  }
  return options;
}

function valueFromEnvironment(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    fail(`required environment variable ${name} is missing`);
  }
  return value.trim();
}

function validatedEnvironment() {
  const values = Object.fromEntries(
    REQUIRED_ENVIRONMENT.map((name) => [name, valueFromEnvironment(name)]),
  );
  if (!d1DatabaseIdPattern.test(values.D1_DATABASE_ID)) {
    fail("D1_DATABASE_ID must be a UUID");
  }
  if (!kvNamespaceIdPattern.test(values.KV_NAMESPACE_ID)) {
    fail("KV_NAMESPACE_ID must be a namespace identifier");
  }
  return values;
}

function parseJsonc(fileName, text) {
  const result = ts.parseConfigFileTextToJson(fileName, text);
  if (result.error !== undefined) {
    fail(
      `unable to parse tracked configuration: ${ts.flattenDiagnosticMessageText(result.error.messageText, " ")}`,
    );
  }
  if (result.config === undefined || typeof result.config !== "object") {
    fail("tracked configuration must be a JSONC object");
  }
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

function resolveEnvironmentConfig(config, values, repositoryRoot, outputOutsideRepository) {
  if (config.env === null || typeof config.env !== "object") {
    fail("tracked configuration must define env");
  }

  let matchedD1 = 0;
  let matchedKv = 0;
  for (const environment of Object.values(config.env)) {
    if (environment === null || typeof environment !== "object") {
      fail("every Worker environment must be an object");
    }
    if (typeof environment.main === "string") {
      environment.main = absolutePathIfNeeded(
        environment.main,
        repositoryRoot,
        outputOutsideRepository,
      );
    }
    if (typeof environment.assets?.directory === "string") {
      environment.assets.directory = absolutePathIfNeeded(
        environment.assets.directory,
        repositoryRoot,
        outputOutsideRepository,
      );
    }
    for (const binding of environment.d1_databases ?? []) {
      if (binding?.binding === "DB") {
        binding.database_id = values.D1_DATABASE_ID;
        matchedD1 += 1;
      }
      if (typeof binding?.migrations_dir === "string") {
        binding.migrations_dir = absolutePathIfNeeded(
          binding.migrations_dir,
          repositoryRoot,
          outputOutsideRepository,
        );
      }
    }
    for (const binding of environment.kv_namespaces ?? []) {
      if (binding?.binding === "CACHE") {
        binding.id = values.KV_NAMESPACE_ID;
        matchedKv += 1;
      }
    }
  }
  if (matchedD1 === 0 || matchedKv === 0) {
    fail("tracked configuration is missing required DB or CACHE bindings");
  }

  const app = config.env.app;
  if (app === null || typeof app !== "object") {
    fail("tracked configuration is missing the app Worker");
  }
  if (app.vars === null || typeof app.vars !== "object") {
    fail("app Worker is missing vars");
  }
  delete app.vars.ACCESS_TEAM_DOMAIN;
  delete app.vars.ACCESS_POLICY_AUD;

  const proofLabels = process.env.DNS_PROOF_LABELS?.trim();
  if (proofLabels !== undefined && proofLabels !== "") {
    const labels = proofLabels.split(",");
    if (labels.length !== 2 || labels.some((label) => !dnsLabelPattern.test(label))) {
      fail("DNS_PROOF_LABELS must contain exactly two lowercase DNS labels");
    }
    const reportAuthDns = config["env"].report_auth_dns;
    const reportingDomain = reportAuthDns?.["vars"]?.REPORTING_DOMAIN;
    if (typeof reportingDomain !== "string" || reportingDomain.trim() === "") {
      fail("report_auth_dns Worker is missing REPORTING_DOMAIN");
    }
    reportAuthDns["vars"].DNS_PROOF_ALLOWLIST = labels
      .map((label) => [label, reportingDomain].join("."))
      .join(",");
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const inputPath = path.resolve(options.input);
  const outputPath = path.resolve(options.output);
  const repositoryRoot = path.dirname(inputPath);
  if (path.basename(inputPath) !== "wrangler.jsonc") {
    fail("input must be the tracked wrangler.jsonc file");
  }
  if (!isOutside(repositoryRoot, outputPath)) {
    fail("output must be an ephemeral path outside the repository");
  }

  const values = validatedEnvironment();
  const config = parseJsonc(inputPath, await readFile(inputPath, "utf8"));
  resolveEnvironmentConfig(config, values, repositoryRoot, true);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
}

main().catch((error) => {
  console.error(`configuration resolution failed: ${error.message}`);
  process.exitCode = 1;
});
