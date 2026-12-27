#!/usr/bin/env node
/* global console, fetch, AbortSignal, TextDecoder */
import { open } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// The operator's Grafana origin and token file are private deployment facts, so they come from
// the environment with no default; a missing or malformed value fails closed.
const ORIGIN_ENV = "RDAP_VERIFY_GRAFANA_ORIGIN";
const TOKEN_FILE_ENV = "RDAP_VERIFY_TOKEN_FILE";
const DATASOURCE_UID = "grafanacloud-logs";
const LIMIT = 1000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_WINDOW_MS = 48 * 60 * 60 * 1000;
const FIELDS = [
  "event",
  "responseClass",
  "targetType",
  "httpStatus",
  "registrableTld",
  "lookupKind",
];
const CLASSES = ["success", "permanent", "not-found", "transient", "unavailable", "no-service"];
const TARGETS = ["monitored-domain", "registrable-apex", "parent-registration", "unresolved"];
const KINDS = ["public-suffix", "bootstrap", "cache", "registration"];

function fail() {
  // Never echo provider errors, manifest contents, identifiers, paths or credentials.
  throw new Error("RDAP verification failed closed");
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value, keys) {
  if (
    !record(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    fail();
}

/** Root supplies this private mapping after verifying release metadata; no live discovery is performed. */
export function validateManifest(value, now = Date.now()) {
  exact(value, [
    "version",
    "stack",
    "datasourceUid",
    "mapping",
    "serviceLabel",
    "serviceValue",
    "start",
    "end",
    "rootMetadata",
  ]);
  if (value.version !== 1 || value.stack !== "robknight" || value.datasourceUid !== DATASOURCE_UID)
    fail();
  exact(value.mapping, FIELDS);
  const paths = [];
  for (const field of FIELDS) {
    const segments = value.mapping[field];
    if (
      !Array.isArray(segments) ||
      segments.length < 1 ||
      segments.length > 8 ||
      segments.some(
        (segment) =>
          typeof segment !== "string" ||
          !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/u.test(segment) ||
          ["__proto__", "prototype", "constructor"].includes(segment),
      )
    )
      fail();
    paths.push(JSON.stringify(segments));
  }
  if (new Set(paths).size !== FIELDS.length) fail();
  if (
    typeof value.serviceLabel !== "string" ||
    !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u.test(value.serviceLabel) ||
    typeof value.serviceValue !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(value.serviceValue)
  )
    fail();
  exact(value.rootMetadata, ["sourceSHA", "deploymentIdentity", "verified"]);
  if (
    value.rootMetadata.verified !== true ||
    typeof value.rootMetadata.sourceSHA !== "string" ||
    !/^[a-f0-9]{40}$/u.test(value.rootMetadata.sourceSHA) ||
    typeof value.rootMetadata.deploymentIdentity !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,128}$/u.test(value.rootMetadata.deploymentIdentity)
  )
    fail();
  for (const field of ["start", "end"]) {
    if (
      typeof value[field] !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value[field]) ||
      !Number.isFinite(Date.parse(value[field])) ||
      new Date(value[field]).toISOString() !== value[field]
    )
      fail();
  }
  const start = Date.parse(value.start);
  const end = Date.parse(value.end);
  if (end <= start || end - start > MAX_WINDOW_MS || start < now - MAX_WINDOW_MS || end > now)
    fail();
  return value;
}

function mapped(line, segments) {
  let current = line;
  for (const segment of segments) {
    if (typeof current === "string") {
      try {
        current = JSON.parse(current);
      } catch {
        fail();
      }
    }
    if (!record(current) || !Object.hasOwn(current, segment)) fail();
    current = current[segment];
  }
  return current;
}
function expectedClass(status) {
  if (status === 200) return "success";
  if (status === 404) return "not-found";
  if (status === 429 || (status >= 500 && status <= 599)) return "transient";
  if (status >= 400 && status <= 499) return "permanent";
  fail();
}

/** Only observed HTTP results qualify; cache and bootstrap success are not registration evidence. */
export function verifyLokiResponse(value, manifest) {
  exact(value, ["status", "data"]);
  if (value.status !== "success") fail();
  if (!record(value.data)) fail();
  const dataKeys = Object.keys(value.data);
  if (
    dataKeys.some((key) => !["resultType", "result", "stats"].includes(key)) ||
    value.data.resultType !== "streams" ||
    !Array.isArray(value.data.result) ||
    value.data.result.length > LIMIT
  )
    fail();
  if (Object.hasOwn(value.data, "stats") && !record(value.data.stats)) fail();
  const classes = Object.fromEntries(CLASSES.map((name) => [name, 0]));
  const targets = Object.fromEntries(TARGETS.map((name) => [name, 0]));
  const httpStatuses = {};
  let observed = 0;
  let ioRegistrationHttp = 0;
  const start = BigInt(Date.parse(manifest.start)) * 1_000_000n;
  const end = BigInt(Date.parse(manifest.end)) * 1_000_000n;
  for (const stream of value.data.result) {
    exact(stream, ["stream", "values"]);
    if (
      !record(stream.stream) ||
      stream.stream[manifest.serviceLabel] !== manifest.serviceValue ||
      !Array.isArray(stream.values)
    )
      fail();
    for (const entry of stream.values) {
      observed += 1;
      if (
        observed >= LIMIT ||
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        !/^\d{19}$/u.test(entry[0]) ||
        typeof entry[1] !== "string"
      )
        fail();
      const timestamp = BigInt(entry[0]);
      if (timestamp < start || timestamp > end) fail();
      let line;
      try {
        line = JSON.parse(entry[1]);
      } catch {
        fail();
      }
      const fields = Object.fromEntries(
        FIELDS.map((field) => [field, mapped(line, manifest.mapping[field])]),
      );
      if (
        fields.event !== "rdap-lookup" ||
        !CLASSES.includes(fields.responseClass) ||
        !TARGETS.includes(fields.targetType) ||
        !KINDS.includes(fields.lookupKind) ||
        typeof fields.registrableTld !== "string" ||
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(fields.registrableTld)
      )
        fail();
      const status = fields.httpStatus;
      if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) fail();
      if (fields.lookupKind === "cache" || fields.lookupKind === "public-suffix") {
        if (status !== null) fail();
      }
      if (status !== null && fields.responseClass !== expectedClass(status)) fail();
      if (fields.targetType === "unresolved" && fields.lookupKind !== "public-suffix") fail();
      classes[fields.responseClass] += 1;
      targets[fields.targetType] += 1;
      if (status !== null) httpStatuses[status] = (httpStatuses[status] ?? 0) + 1;
      if (
        fields.registrableTld === "io" &&
        fields.lookupKind === "registration" &&
        status !== null &&
        ["registrable-apex", "parent-registration"].includes(fields.targetType)
      )
        ioRegistrationHttp += 1;
    }
  }
  if (ioRegistrationHttp === 0) fail();
  return {
    status: "ok",
    observed,
    ioRegistrationHttp,
    classes,
    targets,
    httpStatuses,
  };
}

async function boundedFile(file, ceiling) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (info.size > ceiling) fail();
    const bytes = await handle.readFile();
    if (bytes.byteLength > ceiling) fail();
    return bytes.toString("utf8");
  } finally {
    await handle.close();
  }
}
async function boundedJson(response) {
  if (!response.ok || response.body === null) fail();
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_BYTES)) fail();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) fail();
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function grafanaOrigin(value) {
  if (typeof value !== "string") fail();
  let url;
  try {
    url = new URL(value);
  } catch {
    fail();
  }
  if (url.protocol !== "https:" || url.origin !== value) fail();
  return url.origin;
}

async function main() {
  const origin = grafanaOrigin(process.env[ORIGIN_ENV]);
  const tokenPath = process.env[TOKEN_FILE_ENV];
  if (typeof tokenPath !== "string" || !path.isAbsolute(tokenPath)) fail();
  const args = process.argv.slice(2);
  const manifestPath =
    args.length === 0
      ? process.env.RDAP_REGISTRATION_MANIFEST
      : args.length === 2 && args[0] === "--manifest"
        ? args[1]
        : undefined;
  if (typeof manifestPath !== "string" || !path.isAbsolute(manifestPath)) fail();
  const manifest = validateManifest(JSON.parse(await boundedFile(manifestPath, 16_384)));
  const token = (await boundedFile(tokenPath, 4096)).trim();
  if (token === "" || /\s/u.test(token)) fail();
  const url = new URL(
    `/api/datasources/proxy/uid/${DATASOURCE_UID}/loki/api/v1/query_range`,
    origin,
  );
  url.searchParams.set(
    "query",
    `{${manifest.serviceLabel}=${JSON.stringify(manifest.serviceValue)}} |= "rdap-lookup"`,
  );
  url.searchParams.set("start", (BigInt(Date.parse(manifest.start)) * 1_000_000n).toString());
  url.searchParams.set("end", (BigInt(Date.parse(manifest.end)) * 1_000_000n).toString());
  url.searchParams.set("limit", String(LIMIT));
  url.searchParams.set("direction", "forward");
  // One bounded page; reaching the limit is an inconclusive truncation, never a pass.
  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  console.log(JSON.stringify(verifyLokiResponse(await boundedJson(response), manifest)));
}
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch(() => {
    console.error("RDAP verification failed closed");
    process.exitCode = 1;
  });
}
