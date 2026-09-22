#!/usr/bin/env node
/* global console, fetch */

import { readFile } from "node:fs/promises";
import process from "node:process";

const environments = [
  "smtp_probe",
  "ingest",
  "processor",
  "report_auth_dns",
  "app",
  "mcp",
  "public",
];

function fail(message) {
  throw new Error(message);
}

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) fail(`required environment variable ${name} is missing`);
  return value;
}

function configPath(argumentsList) {
  if (
    argumentsList.length !== 4 ||
    argumentsList[0] !== "--config" ||
    argumentsList[2] !== "--deployment-environment" ||
    !["staging", "production"].includes(argumentsList[3])
  ) {
    fail(
      "usage: verify-deployed-triggers.mjs --config <resolved-config.json> --deployment-environment <staging|production>",
    );
  }
  return argumentsList[1];
}

function sortedUnique(values, label) {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    fail(`${label} is malformed`);
  }
  const sorted = [...values].sort();
  if (new Set(sorted).size !== sorted.length) fail(`${label} contains duplicates`);
  return sorted;
}

function assertEqual(expected, actual, label) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    fail(`${label} differs from tracked configuration`);
  }
}

async function api(path, token) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!response.ok) fail(`Cloudflare read-back failed with HTTP ${response.status}`);
  const body = await response.json();
  if (body?.success !== true) fail("Cloudflare read-back returned an unsuccessful result");
  return body.result;
}

const path = configPath(process.argv.slice(2));
// Relay has a released-production route only; staging deploys the original seven.
if (process.argv[5] === "production") environments.push("relay_control", "relay");
const config = JSON.parse(await readFile(path, "utf8"));
const accountId = requiredEnvironment("CLOUDFLARE_ACCOUNT_ID");
const token = requiredEnvironment("CLOUDFLARE_API_TOKEN");
const readBack = [];

for (const environmentName of environments) {
  const worker = config.env?.[environmentName];
  if (!worker || typeof worker.name !== "string") fail(`missing config for ${environmentName}`);
  const workerName = worker.name;
  const encodedAccount = encodeURIComponent(accountId);
  const encodedWorker = encodeURIComponent(workerName);
  const expectedRoutes = worker.routes ?? [];
  const expectedClassic = sortedUnique(
    expectedRoutes.filter((route) => route.custom_domain !== true).map((route) => route.pattern),
    `${environmentName} routes`,
  );
  const [scheduleResult, routeResult, domainResult] = await Promise.all([
    api(`/accounts/${encodedAccount}/workers/scripts/${encodedWorker}/schedules`, token),
    api(
      `/accounts/${encodedAccount}/workers/services/${encodedWorker}/environments/production/routes?show_zonename=true`,
      token,
    ),
    api(
      `/accounts/${encodedAccount}/workers/domains/records?page=0&per_page=100&service=${encodedWorker}&environment=production`,
      token,
    ),
  ]);
  const expectedCrons = sortedUnique(worker.triggers?.crons ?? [], `${environmentName} crons`);
  const expectedDomains = sortedUnique(
    expectedRoutes.filter((route) => route.custom_domain === true).map((route) => route.pattern),
    `${environmentName} domains`,
  );
  const actualCrons = sortedUnique(
    scheduleResult?.schedules?.map((schedule) => schedule.cron),
    `${environmentName} deployed crons`,
  );
  const actualClassic = sortedUnique(
    routeResult?.map((route) => route.pattern),
    `${environmentName} deployed routes`,
  );
  const actualDomains = sortedUnique(
    domainResult?.map((domain) => domain.hostname),
    `${environmentName} deployed domains`,
  );
  assertEqual(expectedCrons, actualCrons, `${environmentName} cron set`);
  assertEqual(expectedClassic, actualClassic, `${environmentName} route set`);
  assertEqual(expectedDomains, actualDomains, `${environmentName} custom-domain set`);
  readBack.push({
    environment: environmentName,
    worker: workerName,
    crons: actualCrons,
    routes: actualClassic,
    domains: actualDomains,
  });
}

console.log(JSON.stringify(readBack));
