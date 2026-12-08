#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const HISTORICAL_MIGRATIONS = new Map(
  [
    ["app:v1", { tag: "v1", new_sqlite_classes: ["AuthenticatedApiRateLimiter"] }],
    ["app:v2", { tag: "v2", new_sqlite_classes: ["MtaStsPublicationCoordinator"] }],
    ["ingest:v1", { tag: "v1", new_sqlite_classes: ["InboundAdmissionState"] }],
    ["ingest:v2", { tag: "v2", new_sqlite_classes: ["PreQueueDurableInbox"] }],
    ["ingest:v3", { tag: "v3", new_sqlite_classes: ["InboundExtractionCounterState"] }],
    ["processor:v1", { tag: "v1", new_sqlite_classes: ["TenantCoordinator"] }],
    ["public:v1", { tag: "v1", new_sqlite_classes: ["ChatThreadState"] }],
    ["smtp_probe:v1", { tag: "v1", new_sqlite_classes: ["SmtpProbeContainer"] }],
  ].map(([identity, migration]) => [identity, canonicalJson(migration)]),
);

function fail(message) {
  throw new Error(message);
}

function object(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalValue(nested)]),
    );
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function productionDeploySteps(workflowSource) {
  if (typeof workflowSource !== "string") fail("release workflow source must be a string");
  const lines = workflowSource.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^ {2}production-deploy:\s*$/u.test(line));
  if (start < 0) fail("release workflow is missing the production-deploy job");
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/u.test(lines[index])) {
      end = index;
      break;
    }
  }
  const job = lines.slice(start, end);
  const steps = [];
  for (let index = 0; index < job.length; index += 1) {
    const name = /^ {6}- name:\s*(.+?)\s*$/u.exec(job[index])?.[1];
    if (name === undefined) continue;
    const block = [job[index]];
    for (index += 1; index < job.length; index += 1) {
      if (/^ {6}-\s/u.test(job[index])) {
        index -= 1;
        break;
      }
      block.push(job[index]);
    }
    const activeSource = block.filter((line) => !/^\s*#/u.test(line)).join("\n");
    steps.push({ activeSource, name });
  }
  return steps;
}

function unconditionalRunCommand(step) {
  if (/^ {8}(?:if|continue-on-error):/mu.test(step.activeSource)) return null;
  const runLines = step.activeSource
    .split("\n")
    .map((line) => /^ {8}run:\s+(.+)$/u.exec(line)?.[1])
    .filter((line) => line !== undefined);
  if (runLines.length !== 1 || runLines[0] === "|" || runLines[0] === ">") return null;
  return runLines[0];
}

function shellTokens(command) {
  return command.match(/"[^"\r\n]*"|\S+/gu) ?? [];
}

function appliesMigration(step, environment) {
  const command = unconditionalRunCommand(step);
  if (command === null) return false;
  const config = environment === "public" ? "wrangler.bootstrap.json" : "wrangler.production.json";
  const base = [
    "npx",
    "wrangler",
    "deploy",
    "--strict",
    "--cwd",
    '"$RUNNER_TEMP"',
    "--config",
    `"$RUNNER_TEMP/${config}"`,
    "--env",
    environment,
    "--tag",
    '"$RELEASE_SHA"',
  ];
  const allowed = [base];
  if (["app", "mcp"].includes(environment)) {
    allowed.push([...base, "--secrets-file", `"$RUNNER_TEMP/${environment}-secrets.json"`]);
  }
  if (environment === "smtp_probe") {
    allowed.push([...base, "--containers-rollout", "immediate"]);
  }
  const actual = shellTokens(command);
  return allowed.some(
    (candidate) =>
      candidate.length === actual.length &&
      candidate.every((token, index) => token === actual[index]),
  );
}

function resolvedMigrations(config) {
  const environments = object(object(config, "resolved production configuration").env, "env");
  const migrations = [];
  const seen = new Set();
  for (const [environment, workerValue] of Object.entries(environments)) {
    if (!/^[a-z][a-z0-9_]*$/u.test(environment)) fail(`invalid Worker environment ${environment}`);
    const worker = object(workerValue, `env.${environment}`);
    const workerMigrations = worker.migrations ?? [];
    if (!Array.isArray(workerMigrations)) fail(`env.${environment}.migrations must be an array`);
    for (const migrationValue of workerMigrations) {
      const migration = object(migrationValue, `env.${environment} migration`);
      if (typeof migration.tag !== "string" || !/^[A-Za-z0-9._-]+$/u.test(migration.tag)) {
        fail(`env.${environment} contains an invalid migration tag`);
      }
      const identity = `${environment}:${migration.tag}`;
      if (seen.has(identity)) fail(`resolved production configuration repeats ${identity}`);
      seen.add(identity);
      migrations.push({ environment, identity, migration });
    }
  }
  return migrations;
}

export function verifyClassMigrations({ config, workflowSource }) {
  const migrations = resolvedMigrations(config);
  const required = [];
  for (const migration of migrations) {
    const historical = HISTORICAL_MIGRATIONS.get(migration.identity);
    if (historical === undefined) {
      required.push(migration);
    } else if (historical !== canonicalJson(migration.migration)) {
      fail(
        `${migration.identity} differs from the class migration already applied in production; preserve it and add a new migration tag.`,
      );
    }
  }
  const steps = productionDeploySteps(workflowSource);
  for (const step of steps) {
    const appliedIdentity =
      /^Apply Durable Object class migration ([a-z][a-z0-9_]*:[A-Za-z0-9._-]+)$/u.exec(
        step.name,
      )?.[1];
    if (appliedIdentity !== undefined && HISTORICAL_MIGRATIONS.has(appliedIdentity)) {
      fail(
        `${appliedIdentity} is already applied in production; remove "${step.name}" so ordinary releases deploy through staged canary uploads instead of a full pre-canary deploy.`,
      );
    }
  }
  if (required.length === 0) {
    return { migrationCount: migrations.length, requiredDeployments: [] };
  }

  const guardCommand =
    'node scripts/ci/verify-class-migrations.mjs --config "$RUNNER_TEMP/wrangler.production.json" --workflow .github/workflows/release.yml';
  const guardIndex = steps.findIndex((step) => unconditionalRunCommand(step) === guardCommand);
  const uploadIndex = steps.findIndex((step) =>
    /\bwrangler\s+versions\s+upload\b/u.test(step.activeSource),
  );
  for (const { environment, identity } of required) {
    const requiredStepName = `Apply Durable Object class migration ${identity}`;
    const stepIndex = steps.findIndex((step) => step.name === requiredStepName);
    if (
      guardIndex < 0 ||
      uploadIndex < 0 ||
      stepIndex <= guardIndex ||
      stepIndex >= uploadIndex ||
      !appliesMigration(steps[stepIndex], environment)
    ) {
      const config = environment === "public" ? "no-exposure bootstrap" : "resolved production";
      fail(
        `${identity} has no applying release step; add "${requiredStepName}" after the class-migration guard and before staged Worker uploads, running a strict deploy from the ${config} configuration.`,
      );
    }
  }
  return {
    migrationCount: migrations.length,
    requiredDeployments: required.map(({ identity }) => identity),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--config" || args[2] !== "--workflow") {
    throw new Error(
      "usage: verify-class-migrations.mjs --config <resolved-production-config.json> --workflow <release-workflow.yml>",
    );
  }
  const [configSource, workflowSource] = await Promise.all([
    readFile(args[1], "utf8"),
    readFile(args[3], "utf8"),
  ]);
  const result = verifyClassMigrations({ config: JSON.parse(configSource), workflowSource });
  console.log(
    `Durable Object class migration guard passed: ${result.migrationCount} resolved migrations, ${result.requiredDeployments.length} explicit deployments required.`,
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main();
}
