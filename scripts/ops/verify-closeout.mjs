#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const TOP_LEVEL_KEYS = [
  "deployedTriggers",
  "expectedFixtureCounts",
  "expectedTriggers",
  "productionFixtureCounts",
];
const WORKER_ENVIRONMENTS = [
  "app",
  "ingest",
  "mcp",
  "processor",
  "public",
  "report_auth_dns",
  "smtp_probe",
];
const FIXTURE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

function failure(message) {
  throw new Error(message);
}

function exactObject(value, keys, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    failure(`${label} must be an object`);
  }
  const received = Object.keys(value).sort();
  if (received.length !== keys.length || received.some((key, index) => key !== keys[index])) {
    failure(`${label} has an invalid shape`);
  }
  return value;
}

function triggerSet(value, label) {
  if (!Array.isArray(value)) failure(`${label} must be an array`);
  const triggers = value.map((trigger) => {
    if (typeof trigger !== "string" || trigger.trim() === "" || trigger.length > 128) {
      failure(`${label} contains an invalid trigger`);
    }
    return trigger.trim();
  });
  if (new Set(triggers).size !== triggers.length) failure(`${label} contains a duplicate trigger`);
  return [...triggers].sort();
}

function triggerMap(value, label) {
  const map = exactObject(value, WORKER_ENVIRONMENTS, label);
  return Object.fromEntries(
    WORKER_ENVIRONMENTS.map((environment) => [
      environment,
      triggerSet(map[environment], `${label} entry`),
    ]),
  );
}

function fixtureCountMap(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    failure(`${label} must be a non-empty array`);
  }
  const result = new Map();
  for (const entry of value) {
    const row = exactObject(entry, ["count", "key"], `${label} entry`);
    if (typeof row.key !== "string" || !FIXTURE_KEY_PATTERN.test(row.key)) {
      failure(`${label} contains an invalid fixture key`);
    }
    if (!Number.isSafeInteger(row.count) || row.count < 0) {
      failure(`${label} contains an invalid fixture count`);
    }
    if (result.has(row.key)) failure(`${label} contains a duplicate fixture key`);
    result.set(row.key, row.count);
  }
  return result;
}

function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Compare explicitly supplied expected close-out state with independently
 * read-back production state. Fixture keys are used only for matching and are
 * deliberately absent from every result and failure message.
 */
export function verifyCloseoutEvidence(value) {
  const evidence = exactObject(value, TOP_LEVEL_KEYS, "close-out evidence");
  const expectedTriggers = triggerMap(evidence.expectedTriggers, "expected trigger map");
  const deployedTriggers = triggerMap(evidence.deployedTriggers, "deployed trigger map");
  if (
    WORKER_ENVIRONMENTS.some(
      (environment) => !sameStrings(expectedTriggers[environment], deployedTriggers[environment]),
    )
  ) {
    failure("deployed trigger map does not match the expected trigger map");
  }

  const expectedCounts = fixtureCountMap(evidence.expectedFixtureCounts, "expected fixture counts");
  const productionCounts = fixtureCountMap(
    evidence.productionFixtureCounts,
    "production fixture counts",
  );
  if ([...expectedCounts.keys()].some((key) => !productionCounts.has(key))) {
    failure("production fixture key set is incomplete");
  }
  if ([...productionCounts.keys()].some((key) => !expectedCounts.has(key))) {
    failure("production fixture key set contains an unexpected key");
  }
  for (const [key, expectedCount] of expectedCounts) {
    if (productionCounts.get(key) !== expectedCount) {
      failure("production fixture count does not match its expected terminal value");
    }
  }

  return {
    status: "ok",
    workerCount: WORKER_ENVIRONMENTS.length,
    fixtureCount: expectedCounts.size,
  };
}

function inputPath(argumentsList) {
  if (argumentsList.length !== 2 || argumentsList[0] !== "--input") {
    failure("expected exactly --input <evidence-json>");
  }
  const candidate = argumentsList[1];
  if (typeof candidate !== "string" || candidate.trim() === "") {
    failure("--input requires an evidence JSON path");
  }
  return path.resolve(candidate);
}

async function main() {
  const source = await readFile(inputPath(process.argv.slice(2)), "utf8");
  let evidence;
  try {
    evidence = JSON.parse(source);
  } catch {
    failure("evidence input is not valid JSON");
  }
  console.log(JSON.stringify(verifyCloseoutEvidence(evidence)));
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`close-out verification failed: ${error.message}`);
    process.exitCode = 1;
  });
}
