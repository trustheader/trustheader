import { decodeTxtPresentation } from "../assessment/checks/txt";
import type { Resolver } from "../shared/resolver";
import { Sha256 } from "../storage/archive";
import type { TrustedAuthenticationEvidence } from "./authenticity-provenance";
import {
  AuthenticationHeaderError,
  parseAuthenticationEvidence,
} from "./inbound/authentication-results";

const TRUSTED_ARC_DOMAIN = "cloudflare-email.net";
const TRUSTED_AUTHSERV_ID = "mx.cloudflare.net";
const MAX_HEADER_BYTES = 256 * 1024;
const MAX_HEADER_FIELDS = 256;

interface RawHeader {
  readonly name: string;
  readonly raw: string;
  readonly value: string;
}

interface ArcSignature {
  readonly header: RawHeader;
  readonly tags: ReadonlyMap<string, string>;
}

export type ReportArcAuthenticationStatus = "verified-pass" | "verified-fail" | "unavailable";

export interface ReportArcAuthenticationResult {
  readonly status: ReportArcAuthenticationStatus;
  readonly evidence: TrustedAuthenticationEvidence;
}

export interface ReportArcAuthenticationOptions {
  readonly subtle?: SubtleCrypto;
}

/**
 * Verifies the receiving platform's complete instance-1 ARC set before using
 * its RFC 8601 verdict. Header position, Message-ID and platform admission are
 * never substitutes for a valid AMS and ARC-Seal.
 */
export async function verifyReportArcAuthentication(
  rawMessage: Uint8Array,
  reporterDomain: string,
  receivedAt: string,
  resolver: Resolver,
  options: ReportArcAuthenticationOptions = {},
): Promise<ReportArcAuthenticationResult> {
  const unavailable = unavailableEvidence();
  try {
    const normalizedReporter = normalizeDomain(reporterDomain);
    if (normalizedReporter === null || !Number.isFinite(Date.parse(receivedAt))) {
      return { status: "unavailable", evidence: unavailable };
    }
    const message = parseRawMessage(rawMessage);
    const aar = exactlyOne(message.headers, "arc-authentication-results");
    const ams = signature(exactlyOne(message.headers, "arc-message-signature"));
    const seal = signature(exactlyOne(message.headers, "arc-seal"));
    if (!isTrustedInstanceOne(aar, ams, seal)) {
      return { status: "unavailable", evidence: unavailable };
    }

    const [amsKeyBytes, sealKeyBytes] = await Promise.all([
      loadArcKey(resolver, ams.tags),
      loadArcKey(resolver, seal.tags),
    ]);
    if (amsKeyBytes === null || sealKeyBytes === null) {
      return { status: "unavailable", evidence: unavailable };
    }
    const subtle = options.subtle ?? crypto.subtle;
    const amsKey = await subtle.importKey(
      "spki",
      amsKeyBytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sealKey = await subtle.importKey(
      "spki",
      sealKeyBytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (!isAcceptableRsaKey(amsKey) || !isAcceptableRsaKey(sealKey)) {
      return { status: "unavailable", evidence: unavailable };
    }
    if (!(await verifyAms(message, ams, amsKey, subtle))) {
      return { status: "unavailable", evidence: unavailable };
    }
    if (!(await verifySeal(aar, ams.header, seal, sealKey, subtle))) {
      return { status: "unavailable", evidence: unavailable };
    }

    const parsed = parseAuthenticationEvidence(
      { authenticationResults: [], arcAuthenticationResults: [aar.value] },
      { dialect: "rfc8601", arcAuthenticationResults: "rfc8617" },
    );
    const dmarcObservations = parsed.observations.filter(
      (observation) =>
        observation.sourceHeader === "arc-authentication-results" && observation.method === "dmarc",
    );
    const candidates = dmarcObservations.filter(
      (observation) =>
        observation.resultClass === "registered" &&
        (observation.result === "pass" || observation.result === "fail") &&
        observation.evaluatedBy.identifier.toLowerCase() === TRUSTED_AUTHSERV_ID,
    );
    if (dmarcObservations.length !== 1 || candidates.length !== 1) {
      return { status: "unavailable", evidence: unavailable };
    }
    const candidate = candidates[0];
    const headerFrom = candidate?.identityProperties.filter(
      ({ ptype, property }) => ptype === "header" && property === "from",
    );
    if (
      candidate === undefined ||
      candidate.identityProperties.length !== 1 ||
      headerFrom?.length !== 1 ||
      normalizeDomain(headerFrom[0]?.identityDomain ?? null) !== normalizedReporter
    ) {
      return { status: "unavailable", evidence: unavailable };
    }
    const senderAuthentication = candidate.result === "pass" ? "pass" : "fail";
    const sourceEventId = `arc-sha256:${await digestHex(
      binaryBytes(stripWhitespace(requiredTag(seal.tags, "b"))),
      subtle,
    )}`;
    return {
      status: senderAuthentication === "pass" ? "verified-pass" : "verified-fail",
      evidence: {
        provenance: {
          source: "arc-sealed-receipt",
          sourceEventId,
          observedAt: receivedAt,
        },
        senderAuthentication,
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "arc-sealed-verdict",
      },
    };
  } catch (error: unknown) {
    if (
      error instanceof AuthenticationHeaderError ||
      error instanceof ReportArcAuthenticationError ||
      error instanceof DOMException ||
      error instanceof Error
    ) {
      return { status: "unavailable", evidence: unavailable };
    }
    throw error;
  }
}

class ReportArcAuthenticationError extends Error {}

function unavailableEvidence(): TrustedAuthenticationEvidence {
  return {
    provenance: null,
    senderAuthentication: "unknown",
    spfAligned: null,
    dkimAligned: null,
    reasonCode: "email-routing-receipt-unavailable",
  };
}

function parseRawMessage(raw: Uint8Array): {
  readonly headers: readonly RawHeader[];
  readonly body: Uint8Array;
} {
  const boundary = headerBoundary(raw);
  const block = binaryString(raw.subarray(0, boundary + 2));
  const lines = block.split("\r\n");
  const fields: RawHeader[] = [];
  let current = "";
  const push = (): void => {
    if (current === "") return;
    const colon = current.indexOf(":");
    if (colon < 1) throw new ReportArcAuthenticationError();
    const name = current.slice(0, colon).toLowerCase();
    if (!/^[!-9;-~]+$/u.test(name)) throw new ReportArcAuthenticationError();
    fields.push({
      name,
      raw: `${current}\r\n`,
      value: current
        .slice(colon + 1)
        .replace(/\r\n[\t ]/gu, " ")
        .trim(),
    });
    current = "";
  };
  for (const line of lines) {
    if (/^[\t ]/u.test(line)) {
      if (current === "") throw new ReportArcAuthenticationError();
      current += `\r\n${line}`;
    } else {
      push();
      current = line;
    }
  }
  push();
  if (fields.length > MAX_HEADER_FIELDS) throw new ReportArcAuthenticationError();
  return { headers: fields, body: raw.subarray(boundary + 4) };
}

function headerBoundary(raw: Uint8Array): number {
  const maximum = Math.min(raw.length - 4, MAX_HEADER_BYTES);
  for (let index = 0; index <= maximum; index += 1) {
    if (
      raw[index] === 0x0d &&
      raw[index + 1] === 0x0a &&
      raw[index + 2] === 0x0d &&
      raw[index + 3] === 0x0a
    ) {
      return index;
    }
  }
  throw new ReportArcAuthenticationError();
}

function exactlyOne(headers: readonly RawHeader[], name: string): RawHeader {
  const matches = headers.filter((header) => header.name === name);
  if (matches.length !== 1 || matches[0] === undefined) throw new ReportArcAuthenticationError();
  return matches[0];
}

function signature(header: RawHeader): ArcSignature {
  return { header, tags: parseTags(header.value) };
}

function parseTags(value: string): ReadonlyMap<string, string> {
  const tags = new Map<string, string>();
  const segments = value.split(";");
  for (const [index, segment] of segments.entries()) {
    if (segment.trim() === "" && index === segments.length - 1) continue;
    const match = /^\s*([a-z][a-z0-9_]*)\s*=([\s\S]*?)\s*$/iu.exec(segment);
    if (match === null) throw new ReportArcAuthenticationError();
    const name = match[1]?.toLowerCase() ?? "";
    if (tags.has(name)) throw new ReportArcAuthenticationError();
    tags.set(name, match[2] ?? "");
  }
  return tags;
}

function isTrustedInstanceOne(aar: RawHeader, ams: ArcSignature, seal: ArcSignature): boolean {
  const aarInstance = /^i\s*=\s*1\s*;/iu.test(aar.value);
  const queryMethods = tagList(ams.tags.get("q"));
  return (
    aarInstance &&
    requiredTag(ams.tags, "i") === "1" &&
    requiredTag(seal.tags, "i") === "1" &&
    requiredTag(seal.tags, "cv").toLowerCase() === "none" &&
    requiredTag(ams.tags, "a").toLowerCase() === "rsa-sha256" &&
    requiredTag(seal.tags, "a").toLowerCase() === "rsa-sha256" &&
    (queryMethods === null || queryMethods.includes("dns/txt")) &&
    normalizeDomain(requiredTag(ams.tags, "d")) === TRUSTED_ARC_DOMAIN &&
    normalizeDomain(requiredTag(seal.tags, "d")) === TRUSTED_ARC_DOMAIN &&
    !seal.tags.has("h") &&
    !seal.tags.has("bh")
  );
}

async function loadArcKey(
  resolver: Resolver,
  tags: ReadonlyMap<string, string>,
): Promise<ArrayBuffer | null> {
  const selector = requiredTag(tags, "s");
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$/iu.test(selector)) return null;
  const response = await resolver.query(`${selector}._domainkey.${TRUSTED_ARC_DOMAIN}`, "TXT");
  if (response.transport !== "json" || response.message.Status !== 0) return null;
  const records = (response.message.Answer ?? []).filter(({ type }) => type === 16);
  if (records.length !== 1 || records[0] === undefined) return null;
  const decoded = decodeTxtPresentation(records[0].data, { allowUnquoted: true });
  if (decoded === null) return null;
  const keyTags = parseTags(decoded);
  const version = keyTags.get("v");
  if (version !== undefined && (version !== "DKIM1" || keyTags.keys().next().value !== "v"))
    return null;
  if ((keyTags.get("k") ?? "rsa").toLowerCase() !== "rsa") return null;
  const hashes = tagList(keyTags.get("h"));
  if (hashes !== null && !hashes.includes("sha256")) return null;
  const services = tagList(keyTags.get("s"));
  if (services !== null && !services.some((service) => service === "email" || service === "*"))
    return null;
  const encoded = stripWhitespace(requiredTag(keyTags, "p"));
  if (encoded === "") return null;
  const bytes = base64Bytes(encoded);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function tagList(value: string | undefined): readonly string[] | null {
  if (value === undefined) return null;
  const items = value.split(":").map((item) => item.trim().toLowerCase());
  return items.length > 0 && items.every((item) => item !== "") ? items : [];
}

async function verifyAms(
  message: { readonly headers: readonly RawHeader[]; readonly body: Uint8Array },
  ams: ArcSignature,
  key: CryptoKey,
  subtle: SubtleCrypto,
): Promise<boolean> {
  const canonicalization = (ams.tags.get("c") ?? "simple/simple").toLowerCase().split("/");
  const headerMode = canonicalization[0];
  const bodyMode = canonicalization[1] ?? "simple";
  if (
    (headerMode !== "simple" && headerMode !== "relaxed") ||
    (bodyMode !== "simple" && bodyMode !== "relaxed")
  )
    return false;
  const bodyHash = hashCanonicalizedBody(message.body, bodyMode);
  if (!constantBytesEqual(bodyHash, base64Bytes(requiredTag(ams.tags, "bh")))) return false;

  const signedNames = requiredTag(ams.tags, "h")
    .split(":")
    .map((name) => name.trim().toLowerCase());
  if (
    signedNames.length === 0 ||
    !signedNames.includes("from") ||
    signedNames.some(
      (name) => name === "" || name.startsWith("arc-") || name === "authentication-results",
    )
  )
    return false;
  const remaining = message.headers.map((header, index) => ({ header, index }));
  let signed = "";
  let selectedFrom = false;
  for (const name of signedNames) {
    let selected = -1;
    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (remaining[index]?.header.name === name) {
        selected = index;
        break;
      }
    }
    if (selected < 0) continue;
    const [entry] = remaining.splice(selected, 1);
    if (entry !== undefined) {
      signed += canonicalizeHeader(entry.header, headerMode);
      if (name === "from") selectedFrom = true;
    }
  }
  if (!selectedFrom) return false;
  // RFC 6376 section 3.7: the final signature header excludes its trailing CRLF.
  signed += canonicalizeHeader(withEmptyB(ams.header), headerMode).slice(0, -2);
  return subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64Bytes(requiredTag(ams.tags, "b")),
    binaryBytes(signed),
  );
}

function verifySeal(
  aar: RawHeader,
  ams: RawHeader,
  seal: ArcSignature,
  key: CryptoKey,
  subtle: SubtleCrypto,
): Promise<boolean> {
  const signed = `${canonicalizeHeader(aar, "relaxed")}${canonicalizeHeader(
    ams,
    "relaxed",
  )}${canonicalizeHeader(withEmptyB(seal.header), "relaxed").slice(0, -2)}`;
  return subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64Bytes(requiredTag(seal.tags, "b")),
    binaryBytes(signed),
  );
}

function canonicalizeHeader(header: RawHeader, mode: string): string {
  if (mode === "simple") return header.raw;
  const colon = header.raw.indexOf(":");
  const value = header.raw
    .slice(colon + 1, -2)
    .replace(/\r\n[\t ]+/gu, " ")
    .replace(/[\t ]+/gu, " ")
    .trim();
  return `${header.name}:${value}\r\n`;
}

function hashCanonicalizedBody(body: Uint8Array, mode: string): Uint8Array {
  const digest = new Sha256();
  const crlf = new Uint8Array([0x0d, 0x0a]);
  let pendingEmptyLines = 0;
  let nonemptyLines = 0;
  let lineStart = 0;

  while (lineStart <= body.length) {
    let lineEnd = lineStart;
    while (lineEnd < body.length && !(body[lineEnd] === 0x0d && body[lineEnd + 1] === 0x0a)) {
      lineEnd += 1;
    }
    const hasDelimiter = lineEnd < body.length;
    const relaxedEnd =
      mode === "relaxed" ? trailingWhitespaceStart(body, lineStart, lineEnd) : lineEnd;
    const canonicalLineEnd = mode === "relaxed" ? relaxedEnd : lineEnd;
    if (canonicalLineEnd === lineStart) {
      pendingEmptyLines += 1;
    } else {
      for (let index = 0; index < pendingEmptyLines; index += 1) digest.update(crlf);
      pendingEmptyLines = 0;
      if (mode === "simple") digest.update(body.subarray(lineStart, lineEnd));
      else updateRelaxedLineHash(digest, body, lineStart, relaxedEnd);
      digest.update(crlf);
      nonemptyLines += 1;
    }
    if (!hasDelimiter) break;
    lineStart = lineEnd + 2;
  }

  if (nonemptyLines === 0 && mode === "simple") digest.update(crlf);
  return hexBytes(digest.hex());
}

function trailingWhitespaceStart(body: Uint8Array, start: number, end: number): number {
  let index = end;
  while (index > start && (body[index - 1] === 0x09 || body[index - 1] === 0x20)) index -= 1;
  return index;
}

function updateRelaxedLineHash(digest: Sha256, body: Uint8Array, start: number, end: number): void {
  const chunk = new Uint8Array(16_384);
  let chunkLength = 0;
  let pendingWhitespace = false;
  const emit = (byte: number): void => {
    chunk[chunkLength] = byte;
    chunkLength += 1;
    if (chunkLength === chunk.length) {
      digest.update(chunk);
      chunkLength = 0;
    }
  };
  for (let index = start; index < end; index += 1) {
    const byte = body[index];
    if (byte === 0x09 || byte === 0x20) {
      pendingWhitespace = true;
      continue;
    }
    if (pendingWhitespace) emit(0x20);
    pendingWhitespace = false;
    if (byte !== undefined) emit(byte);
  }
  if (chunkLength > 0) digest.update(chunk.subarray(0, chunkLength));
}

function hexBytes(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/u.test(value)) throw new ReportArcAuthenticationError();
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function withEmptyB(header: RawHeader): RawHeader {
  const colon = header.raw.indexOf(":");
  const value = header.raw.slice(colon + 1, -2);
  const match = /(^|;)\s*b\s*=/iu.exec(value);
  if (match === null) throw new ReportArcAuthenticationError();
  const start = match.index + match[0].length;
  const end = value.indexOf(";", start);
  const emptied = `${value.slice(0, start)}${end < 0 ? "" : value.slice(end)}`;
  return { ...header, raw: `${header.raw.slice(0, colon + 1)}${emptied}\r\n`, value: emptied };
}

function requiredTag(tags: ReadonlyMap<string, string>, name: string): string {
  const value = tags.get(name);
  if (value === undefined || value.trim() === "") throw new ReportArcAuthenticationError();
  return value.trim();
}

function normalizeDomain(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
    normalized,
  )
    ? normalized
    : null;
}

function stripWhitespace(value: string): string {
  return value.replace(/[\t\r\n ]/gu, "");
}

function base64Bytes(value: string): Uint8Array {
  const normalized = stripWhitespace(value);
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized) || normalized.length % 4 !== 0) {
    throw new ReportArcAuthenticationError();
  }
  const decoded = atob(normalized);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function binaryString(value: Uint8Array): string {
  let result = "";
  for (let offset = 0; offset < value.length; offset += 16_384) {
    result += String.fromCharCode(...value.subarray(offset, offset + 16_384));
  }
  return result;
}

function binaryBytes(value: string): Uint8Array {
  return Uint8Array.from(value, (character) => character.charCodeAt(0) & 0xff);
}

function constantBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function isAcceptableRsaKey(key: CryptoKey): boolean {
  const algorithm = key.algorithm as { readonly name: string; readonly modulusLength?: number };
  return algorithm.name === "RSASSA-PKCS1-v1_5" && (algorithm.modulusLength ?? 0) >= 1024;
}

async function digestHex(value: Uint8Array, subtle: SubtleCrypto): Promise<string> {
  const digest = new Uint8Array(await subtle.digest("SHA-256", value));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
