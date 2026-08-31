#!/usr/bin/env node

import process from "node:process";
import { pathToFileURL } from "node:url";

const path = "/__proof/environment-isolation";
const markerPattern = /^[0-9a-f]{40}-(?:staging|production)$/u;
const commands = new Set([
  "create",
  "present",
  "absent",
  "remove",
  "teardown",
  "not-found",
  "not-found-or-present",
]);

export async function verifyEnvironmentIsolation(options = {}) {
  const environment = options.environment ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const args = options.arguments ?? process.argv.slice(2);
  const [command, marker, oppositeMarker] = args;
  const teardownArgumentsValid =
    command === "teardown" &&
    args.length === 3 &&
    typeof marker === "string" &&
    markerPattern.test(marker) &&
    typeof oppositeMarker === "string" &&
    markerPattern.test(oppositeMarker) &&
    marker.endsWith("-staging") !== oppositeMarker.endsWith("-staging");
  const singleMarkerArgumentsValid =
    command !== "teardown" &&
    args.length === 2 &&
    typeof marker === "string" &&
    markerPattern.test(marker);
  if (!commands.has(command) || (!teardownArgumentsValid && !singleMarkerArgumentsValid)) {
    throw new Error(
      "usage: verify-environment-isolation.mjs <create|present|absent|remove|not-found|not-found-or-present> <marker> | teardown <local-marker> <opposite-marker>",
    );
  }
  const origin = safeOrigin(required(environment, "E2E_BASE_URL"));
  const headers = {
    "CF-Access-Client-Id": required(environment, "CF_ACCESS_CLIENT_ID"),
    "CF-Access-Client-Secret": required(environment, "CF_ACCESS_CLIENT_SECRET"),
  };

  if (command === "teardown") {
    const response = await request(fetchImpl, origin, marker, "GET", headers);
    if (response.status !== 200) {
      throw new Error(`environment isolation endpoint returned ${response.status}, expected 200`);
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json")) {
      throw new Error("environment isolation endpoint did not return JSON");
    }
    const body = await response.json();
    const present = body?.data?.state?.database;
    if (typeof present !== "boolean" || body?.data?.state?.storage !== present) {
      throw new Error("environment isolation response did not match the required state");
    }
    assertState(body, marker, present);
    assertState(
      await requestJson(fetchImpl, origin, oppositeMarker, "GET", headers),
      oppositeMarker,
      false,
    );
    assertState(await requestJson(fetchImpl, origin, marker, "DELETE", headers), marker, false);
    assertState(await requestJson(fetchImpl, origin, marker, "GET", headers), marker, false);
    return { status: "removed" };
  }

  if (command === "not-found") {
    const response = await request(fetchImpl, origin, marker, "GET", headers);
    if (response.status !== 404) {
      throw new Error(`environment isolation endpoint returned ${response.status}, expected 404`);
    }
    return { status: "not-found" };
  }
  if (command === "not-found-or-present") {
    const response = await request(fetchImpl, origin, marker, "GET", headers);
    if (response.status === 404) return { status: "not-found" };
    if (response.status !== 200) {
      throw new Error(
        `environment isolation endpoint returned ${response.status}, expected 404 or 200`,
      );
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/html")) {
      return { status: "not-found" };
    }
    if (!contentType.includes("application/json")) {
      throw new Error("environment isolation endpoint did not return JSON");
    }
    const body = await response.json();
    const present = body?.data?.state?.database;
    if (typeof present !== "boolean" || body?.data?.state?.storage !== present) {
      throw new Error("environment isolation response did not match the required state");
    }
    assertState(body, marker, present);
    return { status: present ? "present" : "absent" };
  }
  if (command === "create") {
    assertState(await requestJson(fetchImpl, origin, marker, "POST", headers), marker, true);
    assertState(await requestJson(fetchImpl, origin, marker, "GET", headers), marker, true);
    return { status: "present" };
  }
  if (command === "present") {
    assertState(await requestJson(fetchImpl, origin, marker, "GET", headers), marker, true);
    return { status: "present" };
  }
  if (command === "absent") {
    assertState(await requestJson(fetchImpl, origin, marker, "GET", headers), marker, false);
    return { status: "absent" };
  }
  assertState(await requestJson(fetchImpl, origin, marker, "DELETE", headers), marker, false);
  assertState(await requestJson(fetchImpl, origin, marker, "GET", headers), marker, false);
  return { status: "removed" };
}

async function requestJson(fetchImpl, origin, marker, method, accessHeaders) {
  const response = await request(fetchImpl, origin, marker, method, accessHeaders);
  if (response.status !== 200) {
    throw new Error(`environment isolation endpoint returned ${response.status}, expected 200`);
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error("environment isolation endpoint did not return JSON");
  }
  return response.json();
}

function request(fetchImpl, origin, marker, method, accessHeaders) {
  const url = new URL(path, origin);
  const init = { method, headers: { ...accessHeaders } };
  if (method === "GET") {
    url.searchParams.set("marker", marker);
  } else {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify({ marker });
  }
  return fetchImpl(url, init);
}

function assertState(body, marker, present) {
  const data = body?.data;
  if (
    data?.marker !== marker ||
    data?.state?.database !== present ||
    data?.state?.storage !== present ||
    data?.secrets?.sameEnvironment !== "readable" ||
    data?.secrets?.oppositeEnvironment !== "unbound"
  ) {
    throw new Error("environment isolation response did not match the required state");
  }
}

function required(environment, name) {
  const value = environment[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`required environment variable ${name} is missing`);
  }
  return value.trim();
}

function safeOrigin(value) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("E2E_BASE_URL must be an HTTPS origin");
  }
  return url;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyEnvironmentIsolation()
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : "isolation proof failed"}\n`,
      );
      process.exitCode = 1;
    });
}
