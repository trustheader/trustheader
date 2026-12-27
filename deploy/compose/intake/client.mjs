// Shared HTTP intake client, envelope-header extraction, and byte ceilings for self-hosted
// intake adapters. Every self-hosted route delivers raw messages through POST /intake so the
// existing ingest handler and processor hostile-input limits apply identically.

import { createHash } from "node:crypto";

/** Must stay equal to MAX_INTAKE_BYTES in src/selfhost/intake.ts (25 MiB). */
export const MAX_INTAKE_BYTES = 25 * 1024 * 1024;
/** Must stay equal to MAX_HEADER_BYTES in src/selfhost/intake.ts (64 KiB). */
export const MAX_HEADER_BYTES = 64 * 1024;

const MAX_REJECTION_BODY_BYTES = 4 * 1024;
const MAX_REJECTION_REASON_CHARS = 180;
const MAX_ADDRESS_LENGTH = 320;
const DEFAULT_INTAKE_TIMEOUT_MS = 30_000;

const DEFERRABLE_REJECTION_REASONS = new Set([
  "recipient admission budget exceeded",
  "report inbox capacity exceeded",
  "report inbox authority capacity exceeded",
  "inbound analysis capacity unavailable",
]);

/**
 * Returns true when an `/intake` 422 rejection reason reflects temporary admission-budget
 * or inbox-capacity exhaustion that mailbox polling should defer instead of checkpointing.
 */
export function isDeferrableIntakeRejection(reason) {
  if (typeof reason !== "string") return false;
  return DEFERRABLE_REJECTION_REASONS.has(reason.trim().toLowerCase());
}

/**
 * Resolves the effective raw message byte limit. Optional MAX_RAW_REPORT_BYTES
 * may only tighten the 25 MiB intake ceiling and fails closed on invalid input.
 */
export function resolveMaxIntakeBytes(rawValue) {
  if (rawValue === undefined || String(rawValue).trim() === "") return MAX_INTAKE_BYTES;
  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    throw new Error("MAX_RAW_REPORT_BYTES must be a positive integer.");
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("MAX_RAW_REPORT_BYTES must be a positive safe integer.");
  }
  return Math.min(parsed, MAX_INTAKE_BYTES);
}

/** Computes lowercase hex SHA-256 over raw message bytes. */
export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Normalizes a DNS name to lowercase without trailing dots. */
function normalizeDomain(value) {
  return value.trim().toLowerCase().replace(/\.+$/u, "");
}

function hasForbiddenAddressChar(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || code === 0x3c || code === 0x3e) return true;
  }
  return false;
}

/** Validates basic RFC 5321/5322 addr-spec shape without control characters or whitespace. */
export function isValidEnvelopeAddress(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_ADDRESS_LENGTH) return false;
  if (hasForbiddenAddressChar(trimmed)) return false;
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf("@") !== at) return false;
  const local = trimmed.slice(0, at);
  const domain = normalizeDomain(trimmed.slice(at + 1));
  if (local.length > 64 || domain.length === 0 || domain.length > 253) return false;
  return domain
    .split(".")
    .every(
      (label) =>
        label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
    );
}

function isWithinDomain(address, reportingDomain) {
  const normalizedTarget = normalizeDomain(reportingDomain);
  if (normalizedTarget === "") return false;
  const at = address.lastIndexOf("@");
  if (at < 0) return false;
  const domain = normalizeDomain(address.slice(at + 1));
  return domain === normalizedTarget || domain.endsWith(`.${normalizedTarget}`);
}

/** Parses bounded top-level headers from raw message bytes (first 64 KiB before blank line). */
function parseTopLevelHeaderList(rawBytes) {
  const slice = rawBytes.subarray(0, MAX_HEADER_BYTES);
  const text = new TextDecoder("latin1").decode(slice);
  const block = text.split(/\r?\n\r?\n/u, 1)[0] ?? "";
  const unfolded = block.replace(/\r?\n[ \t]+/gu, " ");
  const headers = [];
  for (const line of unfolded.split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name !== "") headers.push([name, value]);
  }
  return headers;
}

/** Extracts valid email addresses from a single RFC 5322 address header value. */
export function extractHeaderAddresses(value) {
  if (typeof value !== "string" || value.trim() === "") return [];
  const results = [];
  const seen = new Set();
  const push = (candidate) => {
    const cleaned = candidate.trim();
    if (!isValidEnvelopeAddress(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(cleaned);
  };

  for (const match of value.matchAll(/<([^<>\s@]+@[^<>\s@]+)>/gu)) {
    if (match[1]) push(match[1]);
  }
  if (results.length > 0) return results;

  for (const token of value.split(/[\s,;()"]+/u)) {
    if (token.includes("@")) push(token);
  }
  return results;
}

/**
 * Derives SMTP-equivalent envelope `from` and `to` addresses from an archived or
 * mailbox-fetched RFC 5322 message's top-level headers.
 */
export function extractEnvelopeFromHeaders(
  rawBytes,
  { reportingDomain, fallbackRecipient, fallbackUser } = {},
) {
  const headers = parseTopLevelHeaderList(rawBytes);
  const valuesFor = (target) => headers.filter(([name]) => name === target).map(([, v]) => v);

  let from = "";
  const returnPaths = valuesFor("return-path");
  let resolvedFrom = false;
  for (const value of returnPaths) {
    if (/^\s*<\s*>\s*$/u.test(value)) {
      from = "";
      resolvedFrom = true;
      break;
    }
    const addresses = extractHeaderAddresses(value);
    if (addresses.length > 0) {
      from = addresses[0];
      resolvedFrom = true;
      break;
    }
  }
  if (!resolvedFrom) {
    for (const value of valuesFor("from")) {
      const addresses = extractHeaderAddresses(value);
      if (addresses.length > 0) {
        from = addresses[0];
        break;
      }
    }
  }

  const recipientCandidates = [];
  for (const headerName of ["delivered-to", "x-original-to", "envelope-to", "to"]) {
    for (const value of valuesFor(headerName)) {
      recipientCandidates.push(...extractHeaderAddresses(value));
    }
  }

  let to = null;
  if (reportingDomain && reportingDomain.trim() !== "") {
    const inScope = recipientCandidates.find((address) => isWithinDomain(address, reportingDomain));
    if (inScope) to = inScope;
  }
  if (to === null && fallbackRecipient && isValidEnvelopeAddress(fallbackRecipient)) {
    to = fallbackRecipient.trim();
  }
  if (to === null && recipientCandidates.length > 0) {
    to = recipientCandidates[0];
  }
  if (to === null && fallbackUser && isValidEnvelopeAddress(fallbackUser)) {
    to = fallbackUser.trim();
  }

  return { from, to };
}

/** Sanitizes an upstream rejection reason for safe single-line protocol or log output. */
export function sanitizeReason(value, fallback = "message rejected") {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .replace(/[^\x20-\x7e]+/gu, " ")
    .trim()
    .slice(0, MAX_REJECTION_REASON_CHARS);
  return cleaned === "" ? fallback : cleaned;
}

function buildIntakeEndpoint(intakeUrl, from, to) {
  const url = new URL(intakeUrl);
  const basePath = url.pathname.replace(/\/+$/u, "");
  url.pathname = basePath.endsWith("/intake") ? basePath : `${basePath}/intake`;
  url.search = "";
  url.hash = "";
  url.searchParams.set("from", from);
  url.searchParams.set("to", to);
  return url.toString();
}

async function readBoundedText(response, maxBytes) {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let ended = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        ended = true;
        break;
      }
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) break;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      chunks.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
      total += Math.min(chunk.byteLength, remaining);
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

/**
 * Posts one raw message to the self-hosted `/intake` endpoint, enforcing the raw
 * byte ceiling before sending and mapping responses to closed delivery outcomes.
 */
export async function deliverToIntake({
  intakeUrl,
  intakeToken,
  from,
  to,
  rawBytes,
  maxBytes = MAX_INTAKE_BYTES,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_INTAKE_TIMEOUT_MS,
}) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength === 0) {
    return { status: "rejected", reason: "empty message" };
  }
  if (bytes.byteLength > maxBytes) {
    return { status: "oversized", reason: "message exceeds maximum intake size" };
  }
  if (!to || !isValidEnvelopeAddress(to)) {
    return { status: "rejected", reason: "invalid envelope recipient" };
  }

  let response;
  try {
    response = await fetchImpl(buildIntakeEndpoint(intakeUrl, from ?? "", to), {
      method: "POST",
      headers: {
        authorization: `Bearer ${intakeToken}`,
        "content-type": "message/rfc822",
      },
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      status: "retry",
      httpStatus: 0,
      reason: sanitizeReason(
        error instanceof Error ? error.message : String(error),
        "network error",
      ),
    };
  }

  if (response.status === 202) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "accepted" };
  }
  if (response.status === 413) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "oversized", reason: "message exceeds maximum intake size" };
  }
  if (response.status === 400) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "rejected", reason: "malformed message" };
  }
  if (response.status === 422) {
    let reason = "message rejected by intake";
    try {
      const text = await readBoundedText(response, MAX_REJECTION_BODY_BYTES);
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && typeof parsed.reason === "string") {
        reason = sanitizeReason(parsed.reason, reason);
      }
    } catch {
      // Closed default rejection reason.
    }
    return { status: "rejected", httpStatus: 422, reason };
  }
  await response.body?.cancel().catch(() => undefined);
  return {
    status: "retry",
    httpStatus: response.status,
    reason: `intake returned HTTP ${String(response.status)}`,
  };
}
