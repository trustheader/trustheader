#!/usr/bin/env node
/* global AbortSignal, console, fetch */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SCHEMA_VERSION = 1;
const DEFAULT_CANARY_PERCENTAGE = 10;
const DEFAULT_SMOKE_SAMPLES = 10;
const DEFAULT_MAX_ERROR_RATE = 0;
const DEFAULT_SETTLE_MS = 5_000;
const PROBE_TIMEOUT_MS = 30_000;
// A deployment takes a few seconds to reach each edge location, and until then the version
// override is ignored. Twelve pauses give the new version a minute to appear.
const PROPAGATION_PAUSE_MS = 5_000;
const PROPAGATION_ATTEMPTS = 13;
const WRANGLER_TIMEOUT_MS = 120_000;
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WORKER_ENV_PATTERN = /^[a-z][a-z0-9_]*$/u;
const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const ASSET_REFERENCE_PATTERN = /\/assets\/[A-Za-z0-9._-]+/gu;

function fail(message, report = undefined) {
  const error = new Error(message);
  if (report !== undefined) error.report = report;
  throw error;
}

function validateSafePaths({ cwd, configPath }) {
  if (typeof cwd !== "string" || cwd.length === 0 || cwd.includes("\0") || !path.isAbsolute(cwd)) {
    fail("Canary deploy requires an explicit absolute --cwd path.");
  }
  if (
    typeof configPath !== "string" ||
    configPath.length === 0 ||
    configPath.includes("\0") ||
    !path.isAbsolute(configPath)
  ) {
    fail("Canary deploy requires an explicit absolute --config path.");
  }
  const normalizedConfig = path.posix.normalize(configPath.replaceAll("\\", "/"));
  if (normalizedConfig.split("/").includes(".wrangler")) {
    fail("Canary deploy refuses generated .wrangler configuration paths.");
  }
}

function validateWorkers(workers) {
  if (!Array.isArray(workers) || workers.length === 0) {
    fail("Canary deploy requires at least one Worker environment.");
  }
  const seen = new Set();
  for (const worker of workers) {
    if (typeof worker !== "string" || !WORKER_ENV_PATTERN.test(worker)) {
      fail(`Invalid Worker environment name: ${String(worker)}`);
    }
    if (seen.has(worker)) {
      fail(`Duplicate Worker environment name: ${worker}`);
    }
    seen.add(worker);
  }
  return workers;
}

function validateUuid(value, label) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    fail(`Invalid Worker version ID for ${label}.`);
  }
  return value.toLowerCase();
}

function validateCanaryPercentage(canaryPercentage, { allowZero = false } = {}) {
  const minimum = allowZero ? 0 : 1;
  if (
    !Number.isSafeInteger(canaryPercentage) ||
    canaryPercentage < minimum ||
    canaryPercentage > 99
  ) {
    fail(`Canary percentage must be an integer between ${minimum} and 99.`);
  }
  return canaryPercentage;
}

function validateReleaseSha(releaseSha) {
  if (releaseSha === undefined || releaseSha === "") return undefined;
  if (typeof releaseSha !== "string" || !SHA_PATTERN.test(releaseSha)) {
    fail("Release SHA must be a 40-character lowercase hexadecimal commit hash.");
  }
  return releaseSha;
}

export function buildDeploymentsListArgs({ cwd, configPath, worker }) {
  validateSafePaths({ cwd, configPath });
  validateWorkers([worker]);
  return [
    "--no-install",
    "wrangler",
    "deployments",
    "list",
    "--json",
    "--cwd",
    cwd,
    "--config",
    configPath,
    "--env",
    worker,
  ];
}

export function buildCanarySplitArgs({
  cwd,
  configPath,
  worker,
  previousVersionId,
  newVersionId,
  canaryPercentage = DEFAULT_CANARY_PERCENTAGE,
  message,
}) {
  validateSafePaths({ cwd, configPath });
  validateWorkers([worker]);
  const pct = validateCanaryPercentage(canaryPercentage, { allowZero: true });
  const prevId = validateUuid(previousVersionId, `${worker} previous version`);
  const nextId = validateUuid(newVersionId, `${worker} new version`);
  if (prevId === nextId) {
    fail(
      `Previous and new version IDs for ${worker} are identical (${nextId}); refusing split deploy.`,
    );
  }
  const previousPercentage = 100 - pct;
  const args = [
    "--no-install",
    "wrangler",
    "versions",
    "deploy",
    "--cwd",
    cwd,
    "--config",
    configPath,
    "--env",
    worker,
    "--version-id",
    prevId,
    "--percentage",
    String(previousPercentage),
    "--version-id",
    nextId,
    "--percentage",
    String(pct),
  ];
  if (typeof message === "string" && message.trim() !== "") {
    args.push("--message", message.trim());
  }
  args.push("--yes");
  return args;
}

export function buildFullDeployArgs({ cwd, configPath, worker, versionId, message }) {
  validateSafePaths({ cwd, configPath });
  validateWorkers([worker]);
  const validId = validateUuid(versionId, `${worker} version`);
  const args = [
    "--no-install",
    "wrangler",
    "versions",
    "deploy",
    "--cwd",
    cwd,
    "--config",
    configPath,
    "--env",
    worker,
    "--version-id",
    validId,
    "--percentage",
    "100",
  ];
  if (typeof message === "string" && message.trim() !== "") {
    args.push("--message", message.trim());
  }
  args.push("--yes");
  return args;
}

function defaultRunWrangler(args) {
  const result = spawnSync("npx", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: WRANGLER_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function isMissingWorkerOutput(output) {
  return (
    output.includes("[code: 10007]") ||
    /has no deployments/iu.test(output) ||
    /does not (?:yet )?exist/iu.test(output) ||
    /script_not_found/iu.test(output)
  );
}

function extractDominantVersion(deployments, worker) {
  if (!Array.isArray(deployments)) {
    fail(`Malformed deployment list JSON while snapshotting ${worker}.`);
  }
  if (deployments.length === 0) {
    return { versionId: null, percentage: null, splitActive: false };
  }
  const ordered = [...deployments].sort((left, right) =>
    String(left?.created_on ?? "").localeCompare(String(right?.created_on ?? "")),
  );
  const latest = ordered.at(-1);
  const versions = latest?.versions;
  if (!Array.isArray(versions) || versions.length === 0) {
    fail(`Latest deployment for ${worker} contains no active version entries.`);
  }
  const sortedVersions = [...versions].sort((left, right) => {
    const percentageDiff = Number(right?.percentage ?? 0) - Number(left?.percentage ?? 0);
    if (percentageDiff !== 0) return percentageDiff;
    return String(left?.version_id ?? "").localeCompare(String(right?.version_id ?? ""));
  });
  const dominant = sortedVersions[0];
  const versionId = validateUuid(dominant?.version_id, `${worker} active deployment`);
  const percentage = Number(dominant?.percentage);
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
    fail(`Active deployment for ${worker} reported an invalid traffic percentage.`);
  }
  return {
    versionId,
    percentage,
    splitActive: versions.length > 1,
  };
}

export async function recordPreviousVersions({
  cwd,
  configPath,
  workers,
  runWrangler = defaultRunWrangler,
  dryRun = false,
}) {
  validateSafePaths({ cwd, configPath });
  validateWorkers(workers);

  const recorded = {};
  for (const worker of workers) {
    if (dryRun) {
      recorded[worker] = { versionId: null, percentage: null, splitActive: false };
      continue;
    }
    const args = buildDeploymentsListArgs({ cwd, configPath, worker });
    const result = await runWrangler(args);
    if (result?.error || result?.status !== 0) {
      const combined = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
      if (isMissingWorkerOutput(combined)) {
        recorded[worker] = { versionId: null, percentage: null, splitActive: false };
        continue;
      }
      fail(
        `Failed to snapshot previous active version for ${worker} (exit ${result?.status ?? "error"}).`,
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(String(result.stdout ?? "").trim());
    } catch {
      fail(`Unable to parse deployments JSON while snapshotting ${worker}.`);
    }
    recorded[worker] = extractDominantVersion(parsed, worker);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    recordedAt: new Date().toISOString(),
    workers: recorded,
  };
}

function requiredEnvValue(environment, name) {
  const value = environment?.[name]?.trim();
  if (value === undefined || value === "") {
    fail(`Canary smoke gate requires ${name}.`);
  }
  return value;
}

function validateHttpsOrigin(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(`Canary smoke gate requires an absolute HTTPS origin for ${label}.`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    fail(`Canary smoke gate requires an exact HTTPS origin for ${label}.`);
  }
  return parsed;
}

function cancelResponseBody(response) {
  try {
    if (typeof response?.body?.cancel === "function") {
      const result = response.body.cancel();
      if (result && typeof result.catch === "function") result.catch(() => {});
    }
  } catch {
    // Ignore cleanup errors on already-consumed or synthetic response bodies.
  }
}

function isHtmlContentType(contentType) {
  return typeof contentType === "string" && contentType.toLowerCase().includes("text/html");
}

export function extractAssetPaths(html) {
  if (typeof html !== "string" || html.length === 0) return [];
  return [...new Set([...html.matchAll(ASSET_REFERENCE_PATTERN)].map((match) => match[0]))];
}

function readExpectedClientAssets(clientIndexPath) {
  if (clientIndexPath === undefined || clientIndexPath === "") return undefined;
  let html;
  try {
    html = readFileSync(clientIndexPath, "utf8");
  } catch {
    fail("Unable to read built client index HTML for asset verification.");
  }
  const assets = extractAssetPaths(html);
  if (assets.length === 0) {
    fail("Built client index HTML references no /assets/ files.");
  }
  return assets;
}

function stripOuterParentheses(expression) {
  let current = expression.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    let quote = null;
    for (let index = 0; index < current.length; index += 1) {
      const character = current[index];
      if (quote !== null) {
        if (character === "\\" && index + 1 < current.length) {
          index += 1;
        } else if (character === quote) {
          quote = null;
        }
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
      } else if (character === "(") {
        depth += 1;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0 && index < current.length - 1) {
          balanced = false;
          break;
        }
      }
    }
    if (!balanced || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function expressionCoversWholeHostname(rawExpression, hostname) {
  if (typeof rawExpression !== "string") return false;
  const normalized = stripOuterParentheses(rawExpression);
  if (normalized.toLowerCase() === "true") return true;
  const exactHostMatch = /^http\.host\s+eq\s+(?:"([^"]+)"|'([^']+)')$/iu.exec(normalized);
  if (exactHostMatch === null) return false;
  const matchedHost = exactHostMatch[1] ?? exactHostMatch[2];
  return matchedHost.toLowerCase() === hostname.toLowerCase();
}

const MAX_VERSION_KEY_EXPRESSION_LENGTH = 4096;
const MAX_VERSION_KEY_EXPRESSION_DEPTH = 32;

/**
 * Pure, deterministic Cloudflare Ruleset Engine functions allowed inside a
 * `Cloudflare-Workers-Version-Key` dynamic expression.
 *
 * Accepted value expressions must reference at least one browser-stable field:
 * - `http.cookie`
 * - `http.request.cookies["<non-empty-name>"]` (with optional `[<non-negative-int>]`)
 * - `ip.src`
 *
 * Rejected expressions fall back to 0% live split on asset-bearing Workers:
 * - Request-specific fields (`http.request.uri.path`, `http.request.uri.query`,
 *   `http.request.full_uri`, `http.request.uri`, `http.request.uri.args[...]`,
 *   `http.request.method`, `http.request.headers[...]`, `http.referer`, `cf.ray_id`,
 *   `cf.random_seed`, `http.request.timestamp.*`, etc.) - whether standalone or
 *   combined with a cookie/IP field in `concat(...)`, `coalesce(...)`, etc.
 * - Constant or hostname-wide values with no per-browser entropy (string literals,
 *   `http.host`, `ip.src.country`, `coalesce("static", ...)`, `cidr(ip.src, 0, 0)`).
 * - Non-deterministic or unknown functions (`uuidv4(...)`, etc.), boolean
 *   predicates, wildcard subscripts (`[*]`), and malformed syntax.
 */
const ALLOWED_AFFINITY_FUNCTIONS = new Map([
  ["coalesce", { minArgs: 1, maxArgs: 32 }],
  ["concat", { minArgs: 1, maxArgs: 32 }],
  ["to_string", { minArgs: 1, maxArgs: 1 }],
  ["regex_replace", { minArgs: 3, maxArgs: 3 }],
  ["substring", { minArgs: 2, maxArgs: 3 }],
  ["lower", { minArgs: 1, maxArgs: 1 }],
  ["upper", { minArgs: 1, maxArgs: 1 }],
  ["len", { minArgs: 1, maxArgs: 1 }],
  ["cidr", { minArgs: 3, maxArgs: 3 }],
  ["sha256", { minArgs: 1, maxArgs: 1 }],
  ["encode_base64", { minArgs: 1, maxArgs: 2 }],
  ["url_decode", { minArgs: 1, maxArgs: 2 }],
]);

function tokenizeVersionKeyExpression(source) {
  const tokens = [];
  let index = 0;

  while (index < source.length) {
    const character = source[index];
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }

    if (
      character === "(" ||
      character === ")" ||
      character === "[" ||
      character === "]" ||
      character === ","
    ) {
      tokens.push({ type: character });
      index += 1;
      continue;
    }

    // Cloudflare Rules language raw string literal: r"...", r#"..."#, r##"..."##
    if (character === "r") {
      let probe = index + 1;
      while (probe < source.length && source[probe] === "#") {
        probe += 1;
      }
      if (probe < source.length && source[probe] === '"') {
        const hashCount = probe - (index + 1);
        const closingDelimiter = `"${"#".repeat(hashCount)}`;
        const contentStart = probe + 1;
        const closeIndex = source.indexOf(closingDelimiter, contentStart);
        if (closeIndex === -1) return null;
        tokens.push({ type: "string", value: source.slice(contentStart, closeIndex) });
        index = closeIndex + closingDelimiter.length;
        continue;
      }
    }

    if (character === '"' || character === "'") {
      const quote = character;
      let cursor = index + 1;
      let value = "";
      let closed = false;
      while (cursor < source.length) {
        const current = source[cursor];
        if (current === "\\") {
          if (cursor + 1 >= source.length) return null;
          value += source[cursor + 1];
          cursor += 2;
          continue;
        }
        if (current === quote) {
          cursor += 1;
          closed = true;
          break;
        }
        value += current;
        cursor += 1;
      }
      if (!closed) return null;
      tokens.push({ type: "string", value });
      index = cursor;
      continue;
    }

    if (
      (character >= "0" && character <= "9") ||
      (character === "-" &&
        index + 1 < source.length &&
        source[index + 1] >= "0" &&
        source[index + 1] <= "9")
    ) {
      let end = character === "-" ? index + 1 : index;
      while (end < source.length && source[end] >= "0" && source[end] <= "9") {
        end += 1;
      }
      const raw = source.slice(index, end);
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) return null;
      tokens.push({ type: "int", value, nonNegative: !raw.startsWith("-") });
      index = end;
      continue;
    }

    if (
      (character >= "a" && character <= "z") ||
      (character >= "A" && character <= "Z") ||
      character === "_"
    ) {
      let end = index + 1;
      while (end < source.length) {
        const nextChar = source[end];
        const isIdentChar =
          (nextChar >= "a" && nextChar <= "z") ||
          (nextChar >= "A" && nextChar <= "Z") ||
          (nextChar >= "0" && nextChar <= "9") ||
          nextChar === "_" ||
          nextChar === ".";
        if (!isIdentChar) break;
        end += 1;
      }
      tokens.push({ type: "ident", value: source.slice(index, end) });
      index = end;
      continue;
    }

    return null;
  }

  return tokens;
}

function isBrowserStableVersionKeyExpression(rawExpression) {
  if (
    typeof rawExpression !== "string" ||
    rawExpression.trim() === "" ||
    rawExpression.length > MAX_VERSION_KEY_EXPRESSION_LENGTH
  ) {
    return false;
  }

  const tokens = tokenizeVersionKeyExpression(rawExpression);
  if (tokens === null || tokens.length === 0) return false;

  let cursor = 0;

  function parseExpression(depth) {
    if (depth > MAX_VERSION_KEY_EXPRESSION_DEPTH || cursor >= tokens.length) return null;
    const token = tokens[cursor];

    if (token.type === "(") {
      cursor += 1;
      const inner = parseExpression(depth + 1);
      if (inner === null || tokens[cursor]?.type !== ")") return null;
      cursor += 1;
      return inner;
    }

    if (token.type === "string") {
      cursor += 1;
      return { kind: "string", value: token.value, hasStableField: false };
    }

    if (token.type === "int") {
      cursor += 1;
      return {
        kind: "int",
        value: token.value,
        nonNegative: token.nonNegative,
        hasStableField: false,
      };
    }

    if (token.type !== "ident") return null;

    // Function call: <allowed_fn>(arg1, arg2, ...)
    if (tokens[cursor + 1]?.type === "(") {
      const spec = ALLOWED_AFFINITY_FUNCTIONS.get(token.value);
      if (spec === undefined) return null;
      const fnName = token.value;
      cursor += 2;

      if (tokens[cursor]?.type === ")") return null;

      const args = [];
      let closed = false;
      while (cursor < tokens.length) {
        const arg = parseExpression(depth + 1);
        if (arg === null) return null;
        args.push(arg);
        if (args.length > spec.maxArgs) return null;
        if (tokens[cursor]?.type === ",") {
          cursor += 1;
          continue;
        }
        if (tokens[cursor]?.type === ")") {
          cursor += 1;
          closed = true;
          break;
        }
        return null;
      }

      if (!closed || args.length < spec.minArgs) return null;

      if (fnName === "coalesce" && !args[0].hasStableField) {
        return null;
      }
      if (fnName === "regex_replace" && (args[1].kind !== "string" || args[2].kind !== "string")) {
        return null;
      }
      if (fnName === "cidr") {
        if (
          args[0].kind !== "field" ||
          args[0].fieldName !== "ip.src" ||
          args[1].kind !== "int" ||
          args[2].kind !== "int" ||
          args[1].value < 1 ||
          args[1].value > 32 ||
          args[2].value < 1 ||
          args[2].value > 128
        ) {
          return null;
        }
      }

      return {
        kind: "call",
        hasStableField: args.some((arg) => arg.hasStableField),
      };
    }

    if (token.value === "http.cookie" || token.value === "ip.src") {
      cursor += 1;
      return { kind: "field", fieldName: token.value, hasStableField: true };
    }

    if (token.value === "http.request.cookies") {
      cursor += 1;
      if (tokens[cursor]?.type !== "[") return null;
      cursor += 1;
      const cookieNameToken = tokens[cursor];
      if (cookieNameToken?.type !== "string" || cookieNameToken.value.trim().length === 0) {
        return null;
      }
      cursor += 1;
      if (tokens[cursor]?.type !== "]") return null;
      cursor += 1;

      // Optional non-negative integer array index (e.g. `http.request.cookies["CF_Authorization"][0]`).
      if (tokens[cursor]?.type === "[") {
        cursor += 1;
        const indexToken = tokens[cursor];
        if (indexToken?.type !== "int" || !indexToken.nonNegative) return null;
        cursor += 1;
        if (tokens[cursor]?.type !== "]") return null;
        cursor += 1;
      }

      return { kind: "field", fieldName: "http.request.cookies", hasStableField: true };
    }

    return null;
  }

  const parsed = parseExpression(0);
  if (parsed === null || cursor !== tokens.length) return false;
  return parsed.hasStableField === true;
}

function getVersionKeyHeaderConfig(rule) {
  if (rule?.enabled === false || rule?.action !== "rewrite") return undefined;
  const headers = rule?.action_parameters?.headers;
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) return undefined;
  const matchingEntry = Object.entries(headers).find(
    ([headerName]) => headerName.toLowerCase() === "cloudflare-workers-version-key",
  );
  return matchingEntry?.[1];
}

function expressionTargetsOnlyDifferentHostname(rawExpression, hostname) {
  if (typeof rawExpression !== "string") return false;
  const normalized = stripOuterParentheses(rawExpression);
  const exactHostMatch = /^http\.host\s+eq\s+(?:"([^"]+)"|'([^']+)')$/iu.exec(normalized);
  if (exactHostMatch === null) return false;
  const matchedHost = exactHostMatch[1] ?? exactHostMatch[2];
  return matchedHost.toLowerCase() !== hostname.toLowerCase();
}

function evaluateRulesetVersionAffinity(rules, hostname) {
  let status = "missing-version-key-transform-rule";
  for (const rule of rules) {
    const headerConfig = getVersionKeyHeaderConfig(rule);
    if (headerConfig === undefined) continue;

    if (expressionTargetsOnlyDifferentHostname(rule?.expression, hostname)) {
      continue;
    }

    const coversWholeHost = expressionCoversWholeHostname(rule?.expression, hostname);
    if (
      coversWholeHost &&
      headerConfig?.operation === "set" &&
      isBrowserStableVersionKeyExpression(headerConfig?.expression)
    ) {
      status = "verified";
      continue;
    }

    if (coversWholeHost && headerConfig?.operation === "set") {
      status = "unstable-version-key-expression";
    } else if (status === "verified") {
      status =
        headerConfig?.operation === "set"
          ? "unstable-version-key-expression"
          : "missing-version-key-transform-rule";
    }
  }
  return status;
}

async function readCloudflareJson(apiPath, token, fetcher) {
  const response = await fetcher(`${CLOUDFLARE_API_BASE}${apiPath}`, {
    method: "GET",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) {
    cancelResponseBody(response);
    return { ok: false, status: response.status, result: null };
  }
  const body = await response.json();
  if (body?.success !== true) {
    return { ok: false, status: response.status, result: null };
  }
  return { ok: true, status: response.status, result: body.result };
}

/**
 * Verify that every custom domain on an asset-bearing Worker is protected by an
 * enabled Cloudflare Request Header Transform Rule (`http_request_late_transform`)
 * that dynamically sets `Cloudflare-Workers-Version-Key` using a browser-stable
 * cookie or client-IP expression (and is not clobbered by a later rule in the
 * same phase).
 *
 * Without edge version affinity, splitting an asset-bearing SPA Worker causes
 * browsers to receive HTML from one version and request hashed JS/CSS chunks
 * from the other version. When affinity cannot be verified (missing rule,
 * request-specific or static key expression, or ungranted Zone Rulesets Read
 * permission), callers must keep the asset-bearing Worker at 0% live split
 * (override-only canary) instead of exposing browsers to asset skew.
 */
export async function verifyWorkerVersionAffinity({
  config,
  worker,
  accountId,
  token,
  fetcher = globalThis.fetch,
}) {
  const workerConfig = config?.env?.[worker];
  if (typeof workerConfig?.name !== "string" || !WORKER_NAME_PATTERN.test(workerConfig.name)) {
    return { verified: false, reason: "missing-worker-name" };
  }
  const hostnames = (workerConfig.routes ?? [])
    .filter((route) => route?.custom_domain === true && typeof route?.pattern === "string")
    .map((route) => route.pattern);
  if (hostnames.length === 0) {
    return { verified: false, reason: "no-custom-domains" };
  }
  if (!accountId || !token) {
    return { verified: false, reason: "missing-cloudflare-credentials" };
  }

  for (const hostname of hostnames) {
    let domainLookup;
    try {
      const query = new URLSearchParams({ hostname, service: workerConfig.name });
      domainLookup = await readCloudflareJson(
        `/accounts/${encodeURIComponent(accountId)}/workers/domains?${query.toString()}`,
        token,
        fetcher,
      );
    } catch {
      return { verified: false, reason: "domain-lookup-network-error" };
    }
    if (!domainLookup.ok || !Array.isArray(domainLookup.result)) {
      return { verified: false, reason: `domain-lookup-http-${domainLookup.status}` };
    }
    const matchingDomains = domainLookup.result.filter(
      (record) => record?.hostname === hostname && record?.service === workerConfig.name,
    );
    if (matchingDomains.length !== 1 || typeof matchingDomains[0]?.zone_id !== "string") {
      return { verified: false, reason: "domain-zone-unresolved" };
    }
    const zoneId = matchingDomains[0].zone_id;

    let rulesetLookup;
    try {
      rulesetLookup = await readCloudflareJson(
        `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/http_request_late_transform/entrypoint`,
        token,
        fetcher,
      );
    } catch {
      return { verified: false, reason: "ruleset-lookup-network-error" };
    }
    if (!rulesetLookup.ok) {
      return { verified: false, reason: `ruleset-lookup-http-${rulesetLookup.status}` };
    }
    const rules = Array.isArray(rulesetLookup.result?.rules) ? rulesetLookup.result.rules : [];
    const affinityStatus = evaluateRulesetVersionAffinity(rules, hostname);
    if (affinityStatus !== "verified") {
      return { verified: false, reason: affinityStatus };
    }
  }

  return { verified: true, hostnameCount: hostnames.length };
}

async function probeHtmlAndHashedAssets({
  appOrigin,
  clientId,
  clientSecret,
  extraHeaders,
  expectedClientAssets,
  fetcher,
}) {
  const indexUrl = new URL("/", appOrigin).toString();
  let html;
  try {
    const htmlResponse = await fetcher(indexUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "CF-Access-Client-Id": clientId,
        "CF-Access-Client-Secret": clientSecret,
        "Cache-Control": "no-cache",
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!htmlResponse?.ok || !isHtmlContentType(htmlResponse?.headers?.get?.("content-type"))) {
      cancelResponseBody(htmlResponse);
      return {
        passed: false,
        checkedAssets: 0,
        failedAssets: 1,
        reason: `html-status-${htmlResponse?.status ?? "unknown"}`,
      };
    }
    html = await htmlResponse.text();
  } catch {
    return { passed: false, checkedAssets: 0, failedAssets: 1, reason: "html-network-error" };
  }

  const assetPaths = extractAssetPaths(html);
  if (assetPaths.length === 0) {
    return { passed: false, checkedAssets: 0, failedAssets: 1, reason: "no-assets-in-html" };
  }
  if (Array.isArray(expectedClientAssets)) {
    const missingExpected = expectedClientAssets.filter((asset) => !assetPaths.includes(asset));
    if (missingExpected.length > 0) {
      return {
        passed: false,
        checkedAssets: 0,
        failedAssets: missingExpected.length,
        reason: "html-missing-built-assets",
      };
    }
  }

  let failedAssets = 0;
  for (const assetPath of assetPaths) {
    const assetUrl = new URL(assetPath, appOrigin).toString();
    try {
      const assetResponse = await fetcher(assetUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "CF-Access-Client-Id": clientId,
          "CF-Access-Client-Secret": clientSecret,
          "Cache-Control": "no-cache",
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      cancelResponseBody(assetResponse);
      const contentType = assetResponse?.headers?.get?.("content-type");
      if (!assetResponse?.ok || isHtmlContentType(contentType)) {
        failedAssets += 1;
      }
    } catch {
      failedAssets += 1;
    }
  }

  return {
    passed: failedAssets === 0,
    checkedAssets: assetPaths.length,
    failedAssets,
    reason: failedAssets === 0 ? "ok" : "asset-probe-failed",
  };
}

export async function runCanarySmokeGate({
  environment = process.env,
  fetcher = globalThis.fetch,
  smokeSamples = DEFAULT_SMOKE_SAMPLES,
  maxErrorRate = DEFAULT_MAX_ERROR_RATE,
  appWorkerName = undefined,
  newAppVersionId = undefined,
  appAffinityVerified = false,
  expectedClientAssets = undefined,
  releaseSha = undefined,
  verifyAppAssets = true,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!Number.isSafeInteger(smokeSamples) || smokeSamples < 1) {
    fail("Canary smoke samples must be a positive integer.");
  }
  if (
    typeof maxErrorRate !== "number" ||
    !Number.isFinite(maxErrorRate) ||
    maxErrorRate < 0 ||
    maxErrorRate > 1
  ) {
    fail("Canary maxErrorRate must be a finite number between 0 and 1.");
  }

  const clientId = requiredEnvValue(environment, "CF_ACCESS_CLIENT_ID");
  const clientSecret = requiredEnvValue(environment, "CF_ACCESS_CLIENT_SECRET");
  const appOrigin = validateHttpsOrigin(
    requiredEnvValue(environment, "E2E_BASE_URL"),
    "E2E_BASE_URL",
  );
  const allowedOrigin = validateHttpsOrigin(
    requiredEnvValue(environment, "E2E_ALLOWED_ORIGIN"),
    "E2E_ALLOWED_ORIGIN",
  );
  if (appOrigin.origin !== allowedOrigin.origin) {
    fail("Canary smoke base URL does not match the allowed origin.");
  }
  const appProbeUrl = new URL("/api/v1/domains", appOrigin).toString();

  let overrideHeaderValue;
  if (appWorkerName !== undefined && newAppVersionId !== undefined) {
    if (typeof appWorkerName !== "string" || !WORKER_NAME_PATTERN.test(appWorkerName)) {
      fail("Resolved app Worker name is invalid for version override header.");
    }
    const validAppVersion = validateUuid(newAppVersionId, "app canary override");
    overrideHeaderValue = `${appWorkerName}="${validAppVersion}"`;
  }

  const pinnedSamples = overrideHeaderValue !== undefined ? Math.ceil(smokeSamples / 2) : 0;
  const blendedSamples = smokeSamples - pinnedSamples;

  let failedSamples = 0;
  const statusCounts = {};

  // Runs before the status samples, so that pinned samples reach the version they ask for.
  let assetProbeChecked = false;
  let assetProbePassed = true;
  let assetProbeSummary = null;
  if (verifyAppAssets && overrideHeaderValue !== undefined) {
    assetProbeChecked = true;
    for (let attempt = 1; attempt <= PROPAGATION_ATTEMPTS; attempt += 1) {
      const summary = await probeHtmlAndHashedAssets({
        appOrigin,
        clientId,
        clientSecret,
        extraHeaders: { "Cloudflare-Workers-Version-Overrides": overrideHeaderValue },
        expectedClientAssets,
        fetcher,
      });
      assetProbeSummary = { ...summary, attempts: attempt };
      if (summary.reason !== "html-missing-built-assets" || attempt === PROPAGATION_ATTEMPTS) break;
      await delay(PROPAGATION_PAUSE_MS);
    }
    assetProbePassed = assetProbeSummary.passed;
    if (!assetProbePassed) {
      failedSamples += Math.max(1, assetProbeSummary.failedAssets);
    }
  }

  for (let index = 0; index < smokeSamples; index += 1) {
    const isPinned = index < pinnedSamples;
    const headers = {
      "CF-Access-Client-Id": clientId,
      "CF-Access-Client-Secret": clientSecret,
      "Cache-Control": "no-cache",
    };
    if (isPinned) {
      headers["Cloudflare-Workers-Version-Overrides"] = overrideHeaderValue;
    }

    try {
      const response = await fetcher(appProbeUrl, {
        method: "GET",
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      cancelResponseBody(response);
      const statusKey = String(response?.status ?? "unknown");
      statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;
      if (!response?.ok) {
        failedSamples += 1;
      }
    } catch {
      statusCounts.network_error = (statusCounts.network_error ?? 0) + 1;
      failedSamples += 1;
    }
  }

  let affinityProbeChecked = false;
  let affinityProbePassed = true;
  let affinityProbeSummary = null;
  if (verifyAppAssets && appAffinityVerified && appWorkerName !== undefined) {
    affinityProbeChecked = true;
    const affinityKey = `canary-probe-${releaseSha ?? "check"}`;
    affinityProbeSummary = await probeHtmlAndHashedAssets({
      appOrigin,
      clientId,
      clientSecret,
      extraHeaders: { "Cloudflare-Workers-Version-Key": affinityKey },
      expectedClientAssets: undefined,
      fetcher,
    });
    affinityProbePassed = affinityProbeSummary.passed;
    if (!affinityProbePassed) {
      failedSamples += Math.max(1, affinityProbeSummary.failedAssets);
    }
  }

  const rawPublicUrl = environment?.PUBLIC_BASE_URL?.trim();
  let publicProbeChecked = false;
  let publicProbePassed = true;
  if (rawPublicUrl !== undefined && rawPublicUrl !== "") {
    publicProbeChecked = true;
    const publicOrigin = validateHttpsOrigin(rawPublicUrl, "PUBLIC_BASE_URL");
    const publicProbeUrl = new URL("/v1/tls", publicOrigin).toString();
    try {
      const response = await fetcher(publicProbeUrl, {
        method: "GET",
        redirect: "manual",
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      cancelResponseBody(response);
      const allow = response?.headers?.get?.("allow");
      const cacheControl = response?.headers?.get?.("cache-control");
      if (response?.status !== 405 || allow !== "POST" || cacheControl !== "no-store") {
        publicProbePassed = false;
        failedSamples += 1;
      }
    } catch {
      publicProbePassed = false;
      failedSamples += 1;
    }
  }

  const extraChecks =
    (assetProbeChecked ? 1 : 0) + (affinityProbeChecked ? 1 : 0) + (publicProbeChecked ? 1 : 0);
  const totalSamples = smokeSamples + extraChecks;
  const errorRate = Math.min(1, failedSamples / totalSamples);
  const passed =
    errorRate <= maxErrorRate &&
    (!publicProbeChecked || publicProbePassed) &&
    (!assetProbeChecked || assetProbePassed) &&
    (!affinityProbeChecked || affinityProbePassed);

  return {
    passed,
    totalSamples,
    failedSamples,
    errorRate,
    maxErrorRate,
    pinnedSamples,
    blendedSamples,
    assetProbeChecked,
    assetProbePassed,
    assetProbeSummary,
    affinityProbeChecked,
    affinityProbePassed,
    affinityProbeSummary,
    publicProbeChecked,
    publicProbePassed,
    statusCounts,
  };
}

function readJsonFile(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    fail(`Unable to read ${label}.`);
  }
}

function loadPreviousSnapshot(previousVersionsPath, workers) {
  const snapshot = readJsonFile(previousVersionsPath, "previous versions snapshot");
  if (
    snapshot === null ||
    typeof snapshot !== "object" ||
    snapshot.schemaVersion !== SCHEMA_VERSION ||
    snapshot.workers === null ||
    typeof snapshot.workers !== "object" ||
    Array.isArray(snapshot.workers)
  ) {
    fail("Previous versions snapshot is malformed.");
  }
  const map = new Map();
  for (const worker of workers) {
    if (!Object.hasOwn(snapshot.workers, worker)) {
      fail(`Previous versions snapshot is missing required Worker entry: ${worker}.`);
    }
    const entry = snapshot.workers[worker];
    if (entry === null || typeof entry !== "object") {
      fail(`Previous versions snapshot entry for ${worker} is malformed.`);
    }
    if (entry.versionId === null) {
      map.set(worker, null);
    } else {
      map.set(worker, validateUuid(entry.versionId, `${worker} previous snapshot`));
    }
  }
  return map;
}

async function resolveNewVersions({ workers, versionDir, newVersions, uploadVersion }) {
  const resolved = new Map();
  for (const worker of workers) {
    let rawId;
    if (typeof uploadVersion === "function") {
      rawId = await uploadVersion(worker);
    } else if (newVersions && Object.hasOwn(newVersions, worker)) {
      rawId = newVersions[worker];
    } else if (typeof versionDir === "string" && versionDir.length > 0) {
      const filePath = path.join(versionDir, `${worker}-version-id`);
      try {
        rawId = readFileSync(filePath, "utf8").trim();
      } catch {
        fail(`Missing uploaded version ID file for ${worker}.`);
      }
    } else {
      fail(`No version source configured for ${worker}.`);
    }
    if (typeof rawId !== "string" || rawId.trim() === "") {
      fail(`Missing uploaded version ID for ${worker}.`);
    }
    resolved.set(worker, validateUuid(rawId.trim(), `${worker} uploaded version`));
  }
  return resolved;
}

function resolveAppWorkerName(config) {
  const name = config?.env?.app?.name;
  if (typeof name === "string" && WORKER_NAME_PATTERN.test(name)) {
    return name;
  }
  return undefined;
}

function isAssetBearingWorker(config, worker) {
  const assets = config?.env?.[worker]?.assets;
  return assets !== undefined && assets !== null;
}

async function executeRollback({
  cwd,
  configPath,
  rampedWorkers,
  bootstrapWorkers,
  releaseSha,
  runWrangler,
}) {
  const rolledBackWorkers = [];
  const failedRollbacks = [];
  const rollbackMessage =
    releaseSha !== undefined
      ? `Automated canary rollback from ${releaseSha}`
      : "Automated canary rollback";

  for (const entry of [...rampedWorkers].reverse()) {
    const args = buildFullDeployArgs({
      cwd,
      configPath,
      worker: entry.worker,
      versionId: entry.previousVersionId,
      message: rollbackMessage,
    });
    try {
      const result = await runWrangler(args);
      if (result?.error || result?.status !== 0) {
        failedRollbacks.push({
          worker: entry.worker,
          previousVersionId: entry.previousVersionId,
          exitStatus: result?.status ?? "error",
        });
      } else {
        rolledBackWorkers.push(entry.worker);
      }
    } catch {
      failedRollbacks.push({
        worker: entry.worker,
        previousVersionId: entry.previousVersionId,
        exitStatus: "exception",
      });
    }
  }

  return {
    rolledBackWorkers,
    failedRollbacks,
    unrollbackableWorkers: bootstrapWorkers.map((entry) => entry.worker),
  };
}

function formatRollbackError(reason, rollbackResult) {
  const { rolledBackWorkers, failedRollbacks, unrollbackableWorkers } = rollbackResult;
  const unrollbackableNote =
    unrollbackableWorkers.length > 0
      ? ` First-ever workers without a prior version: ${unrollbackableWorkers.join(", ")}.`
      : "";
  if (failedRollbacks.length > 0) {
    const failedNames = failedRollbacks.map((item) => item.worker).join(", ");
    const succeededNote =
      rolledBackWorkers.length > 0 ? ` Succeeded rollbacks: ${rolledBackWorkers.join(", ")}.` : "";
    return `CRITICAL: ${reason}; automated canary rollback failed for ${failedNames}.${succeededNote}${unrollbackableNote}`;
  }
  return `${reason}; rolled back ${rolledBackWorkers.length} worker(s) to 100% previous (${rolledBackWorkers.join(", ")}).${unrollbackableNote}`;
}

export async function executeCanaryRamp({
  cwd,
  configPath,
  workers,
  versionDir = undefined,
  newVersions = undefined,
  uploadVersion = undefined,
  previousVersionsPath,
  clientIndexPath = undefined,
  canaryPercentage = DEFAULT_CANARY_PERCENTAGE,
  smokeSamples = DEFAULT_SMOKE_SAMPLES,
  maxErrorRate = DEFAULT_MAX_ERROR_RATE,
  settleMs = DEFAULT_SETTLE_MS,
  releaseSha = undefined,
  dryRun = false,
  dryRunSmokeOutcome = "pass",
  dryRunAppAffinity = "unverified",
  environment = process.env,
  runWrangler = undefined,
  fetcher = globalThis.fetch,
  runSmokeGate = undefined,
  verifyVersionAffinity = undefined,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  validateSafePaths({ cwd, configPath });
  const orderedWorkers = validateWorkers(workers);
  const pct = validateCanaryPercentage(canaryPercentage);
  const validSha = validateReleaseSha(releaseSha);
  if (!Number.isSafeInteger(settleMs) || settleMs < 0) {
    fail("settleMs must be a non-negative integer.");
  }
  if (!["pass", "fail"].includes(dryRunSmokeOutcome)) {
    fail("dryRunSmokeOutcome must be 'pass' or 'fail'.");
  }
  if (!["verified", "unverified"].includes(dryRunAppAffinity)) {
    fail("dryRunAppAffinity must be 'verified' or 'unverified'.");
  }

  const config = readJsonFile(configPath, "Wrangler configuration");
  const appWorkerName = resolveAppWorkerName(config);
  const expectedClientAssets = readExpectedClientAssets(clientIndexPath);
  const previousMap = loadPreviousSnapshot(previousVersionsPath, orderedWorkers);
  const newMap = await resolveNewVersions({
    workers: orderedWorkers,
    versionDir,
    newVersions,
    uploadVersion,
  });

  // Pre-validate every worker transition BEFORE mutating any Worker.
  const assetAffinity = {};
  const workerCanaryPercentages = {};
  const plan = [];
  for (const worker of orderedWorkers) {
    const previousVersionId = previousMap.get(worker);
    const newVersionId = newMap.get(worker);
    if (previousVersionId !== null && previousVersionId === newVersionId) {
      fail(
        `Previous and new version IDs for ${worker} are identical (${newVersionId}); aborting before deployment.`,
      );
    }

    let effectiveCanaryPercentage = previousVersionId === null ? 100 : pct;
    if (previousVersionId !== null && isAssetBearingWorker(config, worker)) {
      let affinityResult;
      if (typeof verifyVersionAffinity === "function") {
        affinityResult = await verifyVersionAffinity({ config, worker });
      } else if (dryRun) {
        affinityResult =
          dryRunAppAffinity === "verified"
            ? { verified: true, hostnameCount: 1 }
            : { verified: false, reason: "dry-run-affinity-unverified" };
      } else {
        affinityResult = await verifyWorkerVersionAffinity({
          config,
          worker,
          accountId: environment?.CLOUDFLARE_ACCOUNT_ID?.trim(),
          token: environment?.CLOUDFLARE_API_TOKEN?.trim(),
          fetcher,
        });
      }
      const verified = affinityResult?.verified === true;
      effectiveCanaryPercentage = verified ? pct : 0;
      assetAffinity[worker] = {
        verified,
        reason: affinityResult?.reason ?? (verified ? "verified" : "unverified"),
        effectiveCanaryPercentage,
      };
    }

    workerCanaryPercentages[worker] = effectiveCanaryPercentage;
    plan.push({
      worker,
      previousVersionId,
      newVersionId,
      effectiveCanaryPercentage,
    });
  }

  const commandTranscript = [];
  const executor =
    runWrangler ??
    (dryRun
      ? (args) => {
          commandTranscript.push(args);
          return { status: 0, stdout: "dry-run ok", stderr: "" };
        }
      : (args) => {
          commandTranscript.push(args);
          return defaultRunWrangler(args);
        });

  const initialMessage =
    validSha !== undefined ? `Initial 100% deploy for ${validSha}` : "Initial 100% deploy";
  const promoteMessage =
    validSha !== undefined ? `Promote 100% rollout for ${validSha}` : "Promote 100% rollout";

  const rampedWorkers = [];
  const bootstrapWorkers = [];

  // Phase 1: Deploy canary split (or 0% override-staged canary for un-affinitized
  // asset-bearing Workers, or 100% for first-ever Workers) in dependency order.
  for (const entry of plan) {
    const canaryMessage =
      validSha !== undefined
        ? `Canary ${entry.effectiveCanaryPercentage}% rollout for ${validSha}`
        : `Canary ${entry.effectiveCanaryPercentage}% rollout`;
    const args =
      entry.previousVersionId === null
        ? buildFullDeployArgs({
            cwd,
            configPath,
            worker: entry.worker,
            versionId: entry.newVersionId,
            message: initialMessage,
          })
        : buildCanarySplitArgs({
            cwd,
            configPath,
            worker: entry.worker,
            previousVersionId: entry.previousVersionId,
            newVersionId: entry.newVersionId,
            canaryPercentage: entry.effectiveCanaryPercentage,
            message: canaryMessage,
          });

    // Track any Worker with a prior version BEFORE invoking deploy so an
    // ambiguous or timed-out split failure still rolls back the attempted
    // Worker to 100% previous instead of risking an orphaned split.
    if (entry.previousVersionId !== null) {
      rampedWorkers.push(entry);
    }

    const result = await executor(args);
    if (result?.error || result?.status !== 0) {
      const rollbackResult = await executeRollback({
        cwd,
        configPath,
        rampedWorkers,
        bootstrapWorkers,
        releaseSha: validSha,
        runWrangler: executor,
      });
      const report = {
        dryRun,
        status: rollbackResult.failedRollbacks.length > 0 ? "rollback-failed" : "rolled-back",
        canaryPercentage: pct,
        workerCanaryPercentages,
        assetAffinity,
        bootstrapWorkers: bootstrapWorkers.map((item) => item.worker),
        promotedWorkers: [],
        rolledBackWorkers: rollbackResult.rolledBackWorkers,
        failedRollbacks: rollbackResult.failedRollbacks,
        unrollbackableWorkers: rollbackResult.unrollbackableWorkers,
        smoke: null,
        commandsExecuted: commandTranscript.length,
      };
      fail(
        formatRollbackError(
          `Partial canary split failed on ${entry.worker} (exit ${result?.status ?? "error"})`,
          rollbackResult,
        ),
        report,
      );
    }

    if (entry.previousVersionId === null) {
      bootstrapWorkers.push(entry);
    }
  }

  // First-ever deploy across all workers: no prior versions exist to hold or roll back to.
  if (rampedWorkers.length === 0) {
    return {
      dryRun,
      status: "initial-deploy",
      canaryPercentage: pct,
      workerCanaryPercentages,
      assetAffinity,
      bootstrapWorkers: bootstrapWorkers.map((item) => item.worker),
      promotedWorkers: [],
      rolledBackWorkers: [],
      failedRollbacks: [],
      smoke: null,
      commandsExecuted: commandTranscript.length,
    };
  }

  // Phase 2: Settle and run smoke + asset-pair + error-rate gate at canary split.
  if (settleMs > 0) {
    await delay(settleMs);
  }

  const appHasAssets = isAssetBearingWorker(config, "app");
  const appAffinityVerified = assetAffinity.app?.verified === true;
  let smokeResult;
  let smokeErrorMessage;
  try {
    if (typeof runSmokeGate === "function") {
      smokeResult = await runSmokeGate({
        canaryPercentage: pct,
        workerCanaryPercentages,
        assetAffinity,
        rampedWorkers,
        appWorkerName,
        newAppVersionId: newMap.get("app"),
      });
    } else if (dryRun) {
      const passed = dryRunSmokeOutcome === "pass";
      smokeResult = {
        passed,
        totalSamples: smokeSamples + (appHasAssets ? 1 : 0),
        failedSamples: passed ? 0 : smokeSamples,
        errorRate: passed ? 0 : 1,
        maxErrorRate,
        pinnedSamples: appWorkerName && newMap.has("app") ? Math.ceil(smokeSamples / 2) : 0,
        blendedSamples:
          appWorkerName && newMap.has("app") ? Math.floor(smokeSamples / 2) : smokeSamples,
        assetProbeChecked: appHasAssets && newMap.has("app"),
        assetProbePassed: passed,
        assetProbeSummary:
          appHasAssets && newMap.has("app")
            ? {
                passed,
                checkedAssets: expectedClientAssets?.length ?? 1,
                failedAssets: passed ? 0 : 1,
                reason: passed ? "ok" : "dry-run-forced-failure",
              }
            : null,
        affinityProbeChecked: appHasAssets && appAffinityVerified,
        affinityProbePassed: passed,
        affinityProbeSummary: null,
        publicProbeChecked: false,
        publicProbePassed: passed,
        statusCounts: passed ? { 200: smokeSamples } : { 500: smokeSamples },
      };
    } else {
      smokeResult = await runCanarySmokeGate({
        environment,
        fetcher,
        smokeSamples,
        maxErrorRate,
        appWorkerName,
        newAppVersionId: newMap.get("app"),
        appAffinityVerified,
        expectedClientAssets,
        releaseSha: validSha,
        verifyAppAssets: appHasAssets,
        delay,
      });
    }
  } catch (error) {
    smokeErrorMessage = error instanceof Error ? error.message : "Canary smoke gate threw";
    smokeResult = { passed: false, error: smokeErrorMessage };
  }

  if (!smokeResult?.passed) {
    const rollbackResult = await executeRollback({
      cwd,
      configPath,
      rampedWorkers,
      bootstrapWorkers,
      releaseSha: validSha,
      runWrangler: executor,
    });
    const gateReason =
      smokeErrorMessage ??
      (smokeResult?.assetProbeChecked && !smokeResult?.assetProbePassed
        ? `Canary dashboard asset probe failed (${smokeResult?.assetProbeSummary?.reason ?? "asset-mismatch"})`
        : smokeResult?.affinityProbeChecked && !smokeResult?.affinityProbePassed
          ? `Canary version-affinity asset probe failed (${smokeResult?.affinityProbeSummary?.reason ?? "affinity-mismatch"})`
          : `Canary smoke/error-rate gate failed (error rate ${((smokeResult?.errorRate ?? 1) * 100).toFixed(1)}% exceeded max ${(maxErrorRate * 100).toFixed(1)}%)`);
    const report = {
      dryRun,
      status: rollbackResult.failedRollbacks.length > 0 ? "rollback-failed" : "rolled-back",
      canaryPercentage: pct,
      workerCanaryPercentages,
      assetAffinity,
      bootstrapWorkers: bootstrapWorkers.map((item) => item.worker),
      promotedWorkers: [],
      rolledBackWorkers: rollbackResult.rolledBackWorkers,
      failedRollbacks: rollbackResult.failedRollbacks,
      unrollbackableWorkers: rollbackResult.unrollbackableWorkers,
      smoke: smokeResult,
      commandsExecuted: commandTranscript.length,
    };
    fail(formatRollbackError(gateReason, rollbackResult), report);
  }

  // Phase 3: Promote all canary-split workers to 100% new version in dependency order.
  const promotedWorkers = [];
  for (const entry of rampedWorkers) {
    const args = buildFullDeployArgs({
      cwd,
      configPath,
      worker: entry.worker,
      versionId: entry.newVersionId,
      message: promoteMessage,
    });
    const result = await executor(args);
    if (result?.error || result?.status !== 0) {
      const rollbackResult = await executeRollback({
        cwd,
        configPath,
        rampedWorkers,
        bootstrapWorkers,
        releaseSha: validSha,
        runWrangler: executor,
      });
      const report = {
        dryRun,
        status: rollbackResult.failedRollbacks.length > 0 ? "rollback-failed" : "rolled-back",
        canaryPercentage: pct,
        workerCanaryPercentages,
        assetAffinity,
        bootstrapWorkers: bootstrapWorkers.map((item) => item.worker),
        promotedWorkers,
        rolledBackWorkers: rollbackResult.rolledBackWorkers,
        failedRollbacks: rollbackResult.failedRollbacks,
        unrollbackableWorkers: rollbackResult.unrollbackableWorkers,
        smoke: smokeResult,
        commandsExecuted: commandTranscript.length,
      };
      fail(
        formatRollbackError(
          `100% promotion failed on ${entry.worker} (exit ${result?.status ?? "error"})`,
          rollbackResult,
        ),
        report,
      );
    }
    promotedWorkers.push(entry.worker);
  }

  return {
    dryRun,
    status: "promoted",
    canaryPercentage: pct,
    workerCanaryPercentages,
    assetAffinity,
    bootstrapWorkers: bootstrapWorkers.map((item) => item.worker),
    promotedWorkers,
    rolledBackWorkers: [],
    failedRollbacks: [],
    smoke: smokeResult,
    commandsExecuted: commandTranscript.length,
  };
}

function parseCliFlags(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith("--")) {
      fail(`Unexpected positional argument: ${token}`);
    }
    if (token === "--dry-run") {
      flags.dryRun = true;
      continue;
    }
    const next = rest[index + 1];
    if (next === undefined || next.startsWith("--")) {
      fail(`Flag ${token} requires a value.`);
    }
    index += 1;
    switch (token) {
      case "--cwd":
        flags.cwd = next;
        break;
      case "--config":
        flags.configPath = next;
        break;
      case "--workers":
        flags.workers = next.split(",").filter((item) => item.length > 0);
        break;
      case "--output":
        flags.outputPath = next;
        break;
      case "--version-dir":
        flags.versionDir = next;
        break;
      case "--previous-versions":
        flags.previousVersionsPath = next;
        break;
      case "--client-index":
        flags.clientIndexPath = next;
        break;
      case "--canary-percentage":
        flags.canaryPercentage = Number(next);
        break;
      case "--smoke-samples":
        flags.smokeSamples = Number(next);
        break;
      case "--max-error-rate":
        flags.maxErrorRate = Number(next);
        break;
      case "--settle-ms":
        flags.settleMs = Number(next);
        break;
      case "--release-sha":
        flags.releaseSha = next;
        break;
      case "--dry-run-smoke-outcome":
        flags.dryRunSmokeOutcome = next;
        break;
      case "--dry-run-app-affinity":
        flags.dryRunAppAffinity = next;
        break;
      default:
        fail(`Unknown flag: ${token}`);
    }
  }
  return { command, flags };
}

async function main() {
  const { command, flags } = parseCliFlags(process.argv.slice(2));
  if (command === "snapshot") {
    if (typeof flags.outputPath !== "string" || !path.isAbsolute(flags.outputPath)) {
      fail("snapshot requires an explicit absolute --output path.");
    }
    const snapshot = await recordPreviousVersions({
      cwd: flags.cwd,
      configPath: flags.configPath,
      workers: flags.workers,
      dryRun: flags.dryRun === true,
    });
    mkdirSync(path.dirname(flags.outputPath), { recursive: true });
    writeFileSync(flags.outputPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  if (command === "ramp") {
    const settleMs =
      flags.settleMs !== undefined ? flags.settleMs : flags.dryRun === true ? 0 : DEFAULT_SETTLE_MS;
    const report = await executeCanaryRamp({
      cwd: flags.cwd,
      configPath: flags.configPath,
      workers: flags.workers,
      versionDir: flags.versionDir,
      previousVersionsPath: flags.previousVersionsPath,
      clientIndexPath: flags.clientIndexPath,
      canaryPercentage: flags.canaryPercentage ?? DEFAULT_CANARY_PERCENTAGE,
      smokeSamples: flags.smokeSamples ?? DEFAULT_SMOKE_SAMPLES,
      maxErrorRate: flags.maxErrorRate ?? DEFAULT_MAX_ERROR_RATE,
      settleMs,
      releaseSha: flags.releaseSha,
      dryRun: flags.dryRun === true,
      dryRunSmokeOutcome: flags.dryRunSmokeOutcome ?? "pass",
      dryRunAppAffinity: flags.dryRunAppAffinity ?? "unverified",
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  fail("Usage: canary-deploy.mjs <snapshot|ramp> [flags]");
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    if (error && typeof error === "object" && error.report !== undefined) {
      console.log(JSON.stringify(error.report, null, 2));
    }
    console.error(error instanceof Error ? error.message : "Canary deploy failed.");
    process.exitCode = 1;
  });
}
