#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import process from "node:process";

function fail(message) {
  throw new Error(message);
}

function parseArguments(argumentsList) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument !== "--staging" && argument !== "--production") {
      fail(
        "usage: verify-isolated-configs.mjs --staging <resolved-config.json> --production <resolved-config.json>",
      );
    }
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for ${argument}`);
    options[argument.slice(2)] = value;
    index += 1;
  }
  if (typeof options.staging !== "string" || typeof options.production !== "string") {
    fail("both --staging and --production are required");
  }
  return options;
}

function add(values, category, value) {
  if (typeof value !== "string" || value.trim() === "") fail(`${category} is malformed`);
  values.get(category).add(value);
}

function resources(config) {
  if (config?.env === null || typeof config?.env !== "object")
    fail("resolved configuration must define env");
  const values = new Map();
  for (const category of [
    "workerName",
    "d1Database",
    "d1DatabaseName",
    "r2Bucket",
    "queue",
    "kvNamespace",
    "durableObjectNamespace",
    "workflow",
    "analyticsDataset",
    "rateLimitNamespace",
    "secretStore",
    "customDomain",
    "configuredHostname",
    "service",
  ])
    values.set(category, new Set());
  for (const worker of Object.values(config.env)) {
    if (worker === null || typeof worker !== "object")
      fail("every Worker configuration must be an object");
    add(values, "workerName", worker.name);
    for (const binding of worker.d1_databases ?? []) {
      add(values, "d1Database", binding.database_id);
      if (typeof binding.database_name === "string")
        add(values, "d1DatabaseName", binding.database_name);
    }
    for (const binding of worker.r2_buckets ?? []) add(values, "r2Bucket", binding.bucket_name);
    for (const binding of [
      ...(worker.queues?.producers ?? []),
      ...(worker.queues?.consumers ?? []),
    ])
      add(values, "queue", binding.queue);
    for (const binding of worker.kv_namespaces ?? []) add(values, "kvNamespace", binding.id);
    for (const binding of worker.durable_objects?.bindings ?? []) {
      add(
        values,
        "durableObjectNamespace",
        `${binding.script_name ?? worker.name}:${binding.class_name}`,
      );
    }
    for (const binding of worker.workflows ?? []) add(values, "workflow", binding.name);
    for (const binding of worker.analytics_engine_datasets ?? [])
      add(values, "analyticsDataset", binding.dataset);
    for (const binding of worker.ratelimits ?? [])
      add(values, "rateLimitNamespace", binding.namespace_id);
    for (const binding of worker.secrets_store_secrets ?? [])
      add(values, "secretStore", binding.store_id);
    for (const route of worker.routes ?? [])
      if (route.custom_domain === true) add(values, "customDomain", route.pattern);
    for (const binding of worker.services ?? []) add(values, "service", binding.service);
    for (const [name, value] of Object.entries(worker.vars ?? {})) {
      if (
        [
          "REPORTING_DOMAIN",
          "NOTIFICATION_FROM_ADDRESS",
          "APPLICATION_BASE_URL",
          "PUBLIC_HOSTED_ASSET_ORIGIN",
        ].includes(name)
      )
        add(values, "configuredHostname", value);
    }
  }
  return values;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const [staging, production] = await Promise.all([
    readFile(options.staging, "utf8").then((text) => JSON.parse(text)),
    readFile(options.production, "utf8").then((text) => JSON.parse(text)),
  ]);
  const stagingResources = resources(staging);
  const productionResources = resources(production);
  for (const [category, stagingValues] of stagingResources) {
    for (const value of stagingValues) {
      if (productionResources.get(category).has(value)) fail(`resolved stacks share a ${category}`);
    }
  }
  console.log("resolved stack isolation verified");
}

main().catch((error) => {
  console.error(`resolved configuration isolation failed: ${error.message}`);
  process.exitCode = 1;
});
