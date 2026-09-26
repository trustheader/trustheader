#!/usr/bin/env node
/* global console, fetch */

import { readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

const apiBase = "https://api.cloudflare.com/client/v4";
const deployedEnvironments = {
  staging: ["smtp_probe", "ingest", "processor", "report_auth_dns", "app", "mcp", "public"],
  production: [
    "smtp_probe",
    "ingest",
    "processor",
    "report_auth_dns",
    "app",
    "mcp",
    "public",
    "relay_control",
    "relay",
  ],
};

function fail(message) {
  throw new Error(message);
}

function hostnameShape(hostname) {
  return `labels=${hostname.split(".").length}`;
}

export function planCustomDomains(declared, live) {
  const seen = new Set();
  return declared.map((domain) => {
    if (seen.has(domain.hostname)) fail("resolved configuration declares a custom domain twice");
    seen.add(domain.hostname);
    const attached = live.filter((record) => record.hostname === domain.hostname);
    if (attached.length > 1) fail("account returned duplicate custom-domain records");
    const current = attached[0];
    const action = !current
      ? "attach"
      : current.service === domain.service && current.environment === "production"
        ? "no-op"
        : "conflict";
    return { ...domain, action };
  });
}

function declaredDomains(config, deploymentEnvironment) {
  if (!config?.env || typeof config.env !== "object") fail("resolved Worker config is malformed");
  return deployedEnvironments[deploymentEnvironment].flatMap((environment) => {
    const worker = config.env[environment];
    if (typeof worker?.name !== "string") fail(`missing Worker name for ${environment}`);
    if (!Array.isArray(worker.routes ?? [])) fail(`routes are malformed for ${environment}`);
    return (worker.routes ?? [])
      .filter((route) => route.custom_domain === true)
      .map((route) => {
        if (typeof route.pattern !== "string" || !/^[a-z0-9.-]+$/i.test(route.pattern)) {
          fail(`custom-domain hostname is malformed for ${environment}`);
        }
        return { environment, service: worker.name, hostname: route.pattern };
      });
  });
}

async function api(path, token, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) fail(`custom-domain API request failed with HTTP ${response.status}`);
  const body = await response.json();
  if (body?.success !== true) fail("custom-domain API request returned an unsuccessful result");
  return body;
}

async function listDomains(account, token) {
  const records = [];
  for (let page = 1; ; page += 1) {
    const body = await api(
      `/accounts/${encodeURIComponent(account)}/workers/domains?page=${page}&per_page=100`,
      token,
    );
    if (!Array.isArray(body.result)) fail("custom-domain list is malformed");
    records.push(...body.result);
    if (page >= (body.result_info?.total_pages ?? 1)) return records;
  }
}

async function owningZone(hostname, account, token) {
  const labels = hostname.split(".");
  for (let offset = 0; offset <= labels.length - 2; offset += 1) {
    const zoneName = labels.slice(offset).join(".");
    const body = await api(`/zones?name=${encodeURIComponent(zoneName)}&per_page=100`, token);
    if (!Array.isArray(body.result)) fail("zone lookup is malformed");
    const zone = body.result.find(
      (candidate) => candidate.name === zoneName && candidate.account?.id === account,
    );
    if (zone && typeof zone.id === "string") return zone.id;
  }
  fail(`no account zone owns custom-domain hostname shape ${hostnameShape(hostname)}`);
}

function argumentsFromCli(args) {
  if (
    args.length !== 4 ||
    args[0] !== "--config" ||
    args[2] !== "--deployment-environment" ||
    !["staging", "production"].includes(args[3])
  ) {
    fail(
      "usage: attach-custom-domains.mjs --config <resolved-config.json> --deployment-environment <staging|production>",
    );
  }
  return args[1];
}

async function main() {
  const path = argumentsFromCli(process.argv.slice(2));
  const config = JSON.parse(await readFile(path, "utf8"));
  const declared = declaredDomains(config, process.argv[5]);
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !token) fail("Cloudflare account ID and API token are required");
  let writes = 0;
  try {
    const plan = planCustomDomains(declared, await listDomains(account, token));
    for (const item of plan) {
      console.log(`${item.environment} ${hostnameShape(item.hostname)} ${item.action}`);
    }
    if (plan.some((item) => item.action === "conflict")) {
      fail("custom domain is attached to another Worker or environment");
    }
    for (const item of plan.filter((entry) => entry.action === "attach")) {
      const latest = planCustomDomains([item], await listDomains(account, token))[0];
      if (latest.action === "conflict") {
        fail(`custom domain changed owner before attach: ${hostnameShape(item.hostname)}`);
      }
      if (latest.action === "no-op") continue;
      const zoneId = await owningZone(item.hostname, account, token);
      await api(`/accounts/${encodeURIComponent(account)}/workers/domains`, token, {
        method: "PUT",
        body: JSON.stringify({
          hostname: item.hostname,
          service: item.service,
          environment: "production",
          zone_id: zoneId,
        }),
      });
      writes += 1;
    }
  } finally {
    console.log(`attach_writes=${writes}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
