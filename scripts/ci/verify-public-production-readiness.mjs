#!/usr/bin/env node
/* global AbortSignal, console, fetch */

import { getServers, Resolver } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

const API_ORIGIN = "https://api.cloudflare.com/client/v4";
const PUBLIC_RESOLVERS = ["8.8.8.8", "9.9.9.9"];
const PUBLIC_PROBE_PATH = "/v1/tls";
const MAX_ATTEMPTS = 24;
const DEADLINE_MS = 180_000;
const RETRY_DELAY_MS = 5_000;
const PROBE_TIMEOUT_MS = 30_000;

function fail(message) {
  throw new Error(message);
}

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) fail("required environment variable " + name + " is missing");
  return value;
}

export function exactPublicTarget(config, publicBaseUrl) {
  const worker = config.env?.public;
  if (!worker || typeof worker.name !== "string") fail("public Worker config is missing");
  const domains = (worker.routes ?? []).filter((route) => route.custom_domain === true);
  const origin = new URL(publicBaseUrl);
  const matches = domains.filter((route) => route.pattern === origin.hostname);
  if (matches.length !== 1 || domains.some((route) => typeof route.pattern !== "string")) {
    fail("PUBLIC_BASE_URL must select exactly one configured public custom domain");
  }
  if (
    origin.protocol !== "https:" ||
    origin.pathname !== "/" ||
    origin.search !== "" ||
    origin.hash !== ""
  ) {
    fail("PUBLIC_BASE_URL must be the exact configured public custom-domain origin");
  }
  if (worker.vars?.PUBLIC_HOSTED_ASSET_ORIGIN !== origin.origin) {
    fail("PUBLIC_BASE_URL differs from the resolved public Worker origin");
  }
  return {
    hostname: origin.hostname,
    service: worker.name,
    url: origin.origin + PUBLIC_PROBE_PATH,
  };
}

export function validateControlPlane({ dnsRecords, domainRecords, hostname, service }) {
  if (!Array.isArray(domainRecords) || domainRecords.length !== 1) {
    fail("public custom-domain read-back must contain exactly one matching record");
  }
  const domain = domainRecords[0];
  if (
    domain?.hostname !== hostname ||
    domain?.service !== service ||
    typeof domain?.zone_id !== "string" ||
    domain.zone_id.length === 0 ||
    typeof domain?.zone_name !== "string" ||
    (hostname !== domain.zone_name && !hostname.endsWith("." + domain.zone_name))
  ) {
    fail("public custom domain is attached to the wrong Worker, environment, hostname, or zone");
  }
  if (!Array.isArray(dnsRecords)) {
    fail("public custom-domain DNS read-back must contain exactly one matching record");
  }
  const addressRecords = dnsRecords.filter((record) => record?.type === "AAAA");
  if (addressRecords.length !== 1) {
    fail("public custom-domain DNS read-back must contain exactly one matching record");
  }
  const record = addressRecords[0];
  if (
    record?.name !== hostname ||
    record?.type !== "AAAA" ||
    record?.content !== "100::" ||
    record?.proxied !== true
  ) {
    fail("public custom-domain DNS record is not the exact proxied AAAA 100:: record");
  }
  return { zoneId: domain.zone_id, zoneName: domain.zone_name };
}

async function cloudflareApi(path, token) {
  const response = await fetch(API_ORIGIN + path, {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) fail("Cloudflare read-back failed with HTTP " + response.status);
  const body = await response.json();
  if (body?.success !== true) fail("Cloudflare read-back returned an unsuccessful result");
  return body.result;
}

async function readControlPlane({ accountId, hostname, service, token }) {
  const domainQuery = new URLSearchParams({
    environment: "production",
    hostname,
    service,
  });
  const domainRecords = await cloudflareApi(
    "/accounts/" + encodeURIComponent(accountId) + "/workers/domains?" + domainQuery.toString(),
    token,
  );
  if (!Array.isArray(domainRecords) || domainRecords.length !== 1) {
    fail("public custom-domain read-back must contain exactly one matching record");
  }
  const zoneId = domainRecords[0]?.zone_id;
  if (typeof zoneId !== "string" || zoneId.length === 0) {
    fail("public custom-domain read-back omitted its zone");
  }
  const dnsQuery = new URLSearchParams({ "name.exact": hostname, per_page: "100" });
  const dnsRecords = await cloudflareApi(
    "/zones/" + encodeURIComponent(zoneId) + "/dns_records?" + dnsQuery.toString(),
    token,
  );
  return validateControlPlane({ dnsRecords, domainRecords, hostname, service });
}

// Answers, or an answer that there are none. Anything else is a failed lookup.
const EMPTY_DNS_ANSWERS = new Set(["ENODATA", "ENOTFOUND", "ESERVFAIL"]);
const RESOLVER_TRANSPORT_ERRORS = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "ETIMEOUT",
]);

function createResolver(servers) {
  const resolver = new Resolver({ timeout: 5_000, tries: 1 });
  resolver.setServers(servers);
  return resolver;
}

function formatServers(servers) {
  return servers.length > 0 ? servers.join(", ") : "none";
}

function formatServerPort(address, port) {
  if (port === undefined) return address;
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

function isResolverTransportError(error) {
  return RESOLVER_TRANSPORT_ERRORS.has(error?.code);
}

function sameServerList(left, right) {
  return left.length === right.length && left.every((server, index) => server === right[index]);
}

async function resolveZoneNameservers(zoneName, defaultServers, fallbackServers) {
  let primaryError;
  if (defaultServers.length > 0) {
    try {
      const nameservers = await createResolver(defaultServers).resolveNs(zoneName);
      return { nameservers, servers: defaultServers };
    } catch (error) {
      if (
        !isResolverTransportError(error) ||
        fallbackServers.length === 0 ||
        sameServerList(defaultServers, fallbackServers)
      ) {
        fail(
          "authoritative NS lookup for " +
            zoneName +
            " failed via resolver [" +
            formatServers(defaultServers) +
            "]: " +
            errorState(error),
        );
      }
      primaryError = error;
    }
  }

  if (fallbackServers.length === 0) {
    fail(
      "authoritative NS lookup for " +
        zoneName +
        " failed: no DNS resolvers configured (default=[" +
        formatServers(defaultServers) +
        "])",
    );
  }

  try {
    const nameservers = await createResolver(fallbackServers).resolveNs(zoneName);
    return { nameservers, servers: fallbackServers };
  } catch (fallbackError) {
    if (primaryError !== undefined) {
      fail(
        "authoritative NS lookup for " +
          zoneName +
          " failed via default resolver [" +
          formatServers(defaultServers) +
          "] (" +
          errorState(primaryError) +
          ") and fallback resolver [" +
          formatServers(fallbackServers) +
          "] (" +
          errorState(fallbackError) +
          ")",
      );
    }
    fail(
      "authoritative NS lookup for " +
        zoneName +
        " failed via fallback resolver [" +
        formatServers(fallbackServers) +
        "]: " +
        errorState(fallbackError),
    );
  }
}

async function resolveNameserverAddresses(nameservers, servers) {
  const resolver = createResolver(servers);
  const results = await Promise.allSettled(
    nameservers.map((nameserver) => resolver.resolve4(nameserver)),
  );
  const addresses = [
    ...new Set(results.flatMap((result) => (result.status === "fulfilled" ? result.value : []))),
  ];
  const errors = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  return { addresses, errors };
}

export async function authoritativeAddresses(
  hostname,
  zoneName,
  { authoritativePort, defaultServers = getServers(), fallbackServers = PUBLIC_RESOLVERS } = {},
) {
  const { nameservers, servers: recursiveServers } = await resolveZoneNameservers(
    zoneName,
    defaultServers,
    fallbackServers,
  );
  if (nameservers.length === 0) {
    fail(
      "zone " +
        zoneName +
        " has no authoritative nameservers via resolver [" +
        formatServers(recursiveServers) +
        "]",
    );
  }

  let activeRecursiveServers = recursiveServers;
  let nsAddressResolution = await resolveNameserverAddresses(nameservers, activeRecursiveServers);
  if (
    nsAddressResolution.addresses.length === 0 &&
    nsAddressResolution.errors.some(isResolverTransportError) &&
    fallbackServers.length > 0 &&
    !sameServerList(activeRecursiveServers, fallbackServers)
  ) {
    const fallbackResolution = await resolveNameserverAddresses(nameservers, fallbackServers);
    if (fallbackResolution.addresses.length > 0) {
      activeRecursiveServers = fallbackServers;
      nsAddressResolution = fallbackResolution;
    } else {
      const primaryReasons = [...new Set(nsAddressResolution.errors.map(errorState))].join("; ");
      const fallbackReasons = [...new Set(fallbackResolution.errors.map(errorState))].join("; ");
      fail(
        "authoritative nameserver addresses did not resolve via default resolver [" +
          formatServers(activeRecursiveServers) +
          "] (" +
          primaryReasons +
          ") or fallback resolver [" +
          formatServers(fallbackServers) +
          "] (" +
          fallbackReasons +
          ")",
      );
    }
  }

  if (nsAddressResolution.addresses.length === 0) {
    const reasons = [...new Set(nsAddressResolution.errors.map(errorState))].join("; ");
    fail(
      "authoritative nameserver addresses did not resolve via resolver [" +
        formatServers(activeRecursiveServers) +
        "]" +
        (reasons ? ": " + reasons : ""),
    );
  }

  const authoritativeServers = nsAddressResolution.addresses.map((address) =>
    formatServerPort(address, authoritativePort),
  );
  const authoritativeResolver = createResolver(authoritativeServers);
  const lookupResults = await Promise.allSettled([
    authoritativeResolver.resolve4(hostname),
    authoritativeResolver.resolve6(hostname),
  ]);
  const addresses = [
    ...new Set(
      lookupResults.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    ),
  ];
  const failures = lookupResults
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  const unexpectedFailure = failures.find((error) => !EMPTY_DNS_ANSWERS.has(error?.code));
  if (unexpectedFailure !== undefined) {
    const details = [...new Set(failures.map(errorState))].join("; ");
    fail(
      "authoritative DNS lookup failed via resolver [" +
        formatServers(authoritativeServers) +
        "]: " +
        details,
    );
  }
  if (addresses.length === 0) {
    const details = [...new Set(failures.map(errorState))].join("; ");
    fail(
      "authoritative DNS returned no public address via resolver [" +
        formatServers(authoritativeServers) +
        "]" +
        (details ? ": " + details : ""),
    );
  }
  return addresses;
}

async function answeredAddresses(lookup) {
  try {
    return await lookup;
  } catch (error) {
    if (EMPTY_DNS_ANSWERS.has(error?.code)) return [];
    throw error;
  }
}

// Plain DNS, because the network some release runners use blocks DNS-over-HTTPS. That network also
// redirects port 53 to its own resolver, so on those runners this proves that a recursive resolver
// sees the name, not that this named one does.
export async function publicResolverAddresses(hostname, servers = PUBLIC_RESOLVERS) {
  const resolver = createResolver(servers);
  const answers = await Promise.all([
    answeredAddresses(resolver.resolve4(hostname)),
    answeredAddresses(resolver.resolve6(hostname)),
  ]);
  const addresses = [...new Set(answers.flat())];
  if (addresses.length === 0) fail("independent public DNS resolver returned no public address");
  return addresses;
}

async function httpsStatus(url, timeoutMs) {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.url !== url) fail("public HTTPS response came from a different URL");
  return validatePublicHttpsResponse(response);
}

export function validatePublicHttpsResponse(response) {
  if (
    response.status !== 405 ||
    response.headers.get("allow") !== "POST" ||
    response.headers.get("cache-control") !== "no-store"
  ) {
    fail("public HTTPS probe returned an unexpected response contract");
  }
  return response.status;
}

function errorState(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function waitForReadiness({
  authoritativeProbe,
  deadlineMs = DEADLINE_MS,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  httpsProbe,
  maxAttempts = MAX_ATTEMPTS,
  now = Date.now,
  publicProbe,
  retryDelayMs = RETRY_DELAY_MS,
}) {
  const deadline = now() + deadlineMs;
  let lastState = {};
  for (let attempt = 1; attempt <= maxAttempts && now() < deadline; attempt += 1) {
    const remaining = deadline - now();
    let deadlineTimer;
    const batch = Promise.allSettled([
      authoritativeProbe(),
      publicProbe(),
      httpsProbe(Math.max(1, Math.min(PROBE_TIMEOUT_MS, remaining))),
    ]);
    const results = await Promise.race([
      batch,
      new Promise((resolve) => {
        deadlineTimer = setTimeout(() => resolve(undefined), remaining);
      }),
    ]);
    clearTimeout(deadlineTimer);
    if (results === undefined) {
      lastState = {
        attempt,
        authoritative: "deadline exceeded",
        public: "deadline exceeded",
        https: "deadline exceeded",
      };
      break;
    }
    const [authoritative, publicResolution, https] = results;
    lastState = {
      attempt,
      authoritative:
        authoritative.status === "fulfilled"
          ? "addresses=" + authoritative.value.length
          : "error=" + errorState(authoritative.reason),
      public:
        publicResolution.status === "fulfilled"
          ? "addresses=" + publicResolution.value.length
          : "error=" + errorState(publicResolution.reason),
      https:
        https.status === "fulfilled"
          ? "status=" + https.value
          : "error=" + errorState(https.reason),
    };
    if (
      now() < deadline &&
      authoritative.status === "fulfilled" &&
      publicResolution.status === "fulfilled" &&
      https.status === "fulfilled" &&
      https.value === 405
    ) {
      return lastState;
    }
    const sleepMs = Math.min(retryDelayMs, deadline - now());
    if (attempt < maxAttempts && sleepMs > 0) await delay(sleepMs);
  }
  fail("public production readiness timed out; last state: " + JSON.stringify(lastState));
}

async function main() {
  const argumentsList = process.argv.slice(2);
  if (argumentsList.length !== 2 || argumentsList[0] !== "--config") {
    fail(
      "usage: verify-public-production-readiness.mjs --config <resolved-production-config.json>",
    );
  }
  const config = JSON.parse(await readFile(argumentsList[1], "utf8"));
  const target = exactPublicTarget(config, requiredEnvironment("PUBLIC_BASE_URL"));
  const accountId = requiredEnvironment("CLOUDFLARE_ACCOUNT_ID");
  const token = requiredEnvironment("CLOUDFLARE_API_TOKEN");
  const { zoneName } = await readControlPlane({ ...target, accountId, token });
  const ready = await waitForReadiness({
    authoritativeProbe: () => authoritativeAddresses(target.hostname, zoneName),
    httpsProbe: (timeoutMs) => httpsStatus(target.url, timeoutMs),
    publicProbe: () => publicResolverAddresses(target.hostname),
  });
  console.log(JSON.stringify({ hostname: target.hostname, zoneName, ...ready }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
