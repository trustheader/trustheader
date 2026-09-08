import { ReceiptIngestBudget } from "../budget";
import {
  attachInboundExtractionDiagnostic,
  diagnosticForError,
  initialInboundExtractionDiagnosticState,
  observeInboundExtractionLine,
} from "./extraction-diagnostic";
import { parseHeaderFromIdentity } from "./sender-evidence";
import {
  type BoundedInboundHeaders,
  type ExtractedInboundCopy,
  INBOUND_CAPTURE_OTHER_HEADER,
  type InboundSenderIdentity,
} from "./types";

export const MAX_HEADER_BYTES = 256 * 1024;
export const MAX_LINE_BYTES = 16 * 1024;
export const MAX_NON_MESSAGE_PART_BYTES = 64 * 1024;
const MAX_VALUES_PER_HEADER = 16;
export const MAX_CAPTURE_HEADER_NAMES = 96;
export const MAX_HEADER_VALUE_BYTES = 2 * 1024;
const utf8Encoder = new TextEncoder();
const captureHeaderNames = new Set([
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
  "arc-seal",
  "list-id",
]);
const authenticationIdentityHeaderNames = new Set([
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
]);
const authenticationPropertyMailboxLocalPart =
  /(\b[a-z][a-z0-9-]*(?:\s*\.\s*[a-z][a-z0-9-]*)?\s*=\s*)(?:"(?:\\.|[^"\\])*"|[!#$%&'*+\-/=?^_`{|}~a-z0-9.]+)@/giu;
const standaloneMailboxLocalPart =
  /(^|[\s()<>{}\x5b\x5d,;:"'])(?:"(?:\\.|[^"\\])*"|[!#$%&'*+\-/=?^_`{|}~a-z0-9.]+)@/giu;
const extractedSenderIdentities = new WeakMap<
  ExtractedInboundCopy,
  { readonly outer: InboundSenderIdentity | null; readonly embedded: InboundSenderIdentity | null }
>();
const captureStructureOutcomes = new WeakMap<
  ExtractedInboundCopy,
  InboundCaptureStructureOutcome
>();

/**
 * The structural capture buffer is deliberately bounded. This outcome lets
 * the edge distinguish that refusal from a message which simply had no
 * capture mode, without serialising any header value or identity.
 */
export type InboundCaptureStructureOutcome = "available" | "header-name-cardinality-exceeded";

/** One-shot ingest-only handoff. Raw identities are never enumerable or serializable. */
export function takeExtractedInboundSender(
  extracted: ExtractedInboundCopy,
): InboundSenderIdentity | null {
  const identities = extractedSenderIdentities.get(extracted);
  extractedSenderIdentities.delete(extracted);
  return identities?.embedded ?? identities?.outer ?? null;
}

/** One-shot capture-only handoff; it is never part of the Queue message. */
export function takeInboundCaptureStructureOutcome(
  extracted: ExtractedInboundCopy,
): InboundCaptureStructureOutcome | undefined {
  const outcome = captureStructureOutcomes.get(extracted);
  captureStructureOutcomes.delete(extracted);
  return outcome;
}

const retainedNames = new Set([
  "from",
  "to",
  "cc",
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
  "arc-seal",
  "list-id",
]);

interface MutableHeaders {
  from: string[];
  to: string[];
  cc: string[];
  authenticationResults: string[];
  receivedSpf: string[];
  arcAuthenticationResults: string[];
  arcSeals: string[];
  listIds: string[];
}

function emptyHeaders(): MutableHeaders {
  return {
    from: [],
    to: [],
    cc: [],
    authenticationResults: [],
    receivedSpf: [],
    arcAuthenticationResults: [],
    arcSeals: [],
    listIds: [],
  };
}

function domains(values: readonly string[]): string[] {
  const result = new Set<string>();
  for (const value of values) {
    for (const match of value.matchAll(/@([a-z0-9](?:[a-z0-9.-]*[a-z0-9]))/gi)) {
      const domain = match[1]?.toLowerCase();
      if (domain !== undefined) result.add(domain);
    }
  }
  return [...result].slice(0, MAX_VALUES_PER_HEADER);
}

function freezeHeaders(headers: MutableHeaders): {
  readonly bounded: BoundedInboundHeaders;
  readonly sender: ReturnType<typeof parseHeaderFromIdentity>;
} {
  const sender = headers.from.length === 1 ? parseHeaderFromIdentity(headers.from[0]) : null;
  return {
    bounded: {
      senderDomain: sender?.address.slice(sender.address.lastIndexOf("@") + 1) ?? null,
      recipientDomains: domains([...headers.to, ...headers.cc]),
      authenticationResults: headers.authenticationResults,
      receivedSpf: headers.receivedSpf,
      arcAuthenticationResults: headers.arcAuthenticationResults,
      arcSeals: headers.arcSeals,
      listIdDomains: listIdDomains(headers.listIds),
    },
    sender,
  };
}

function listIdDomains(values: readonly string[]): string[] {
  const result = new Set<string>();
  for (const value of values) {
    const bracketed = /<\s*([^<>\s]+)\s*>/u.exec(value)?.[1] ?? value.trim();
    const domain = bracketed.toLowerCase().replace(/\.$/u, "");
    if (isDomain(domain)) result.add(domain);
  }
  return [...result].slice(0, MAX_VALUES_PER_HEADER);
}

function isDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  );
}

function headerValues(headers: MutableHeaders, name: string): string[] | null {
  if (!retainedNames.has(name)) return null;
  return name === "authentication-results"
    ? headers.authenticationResults
    : name === "received-spf"
      ? headers.receivedSpf
      : name === "arc-authentication-results"
        ? headers.arcAuthenticationResults
        : name === "arc-seal"
          ? headers.arcSeals
          : name === "list-id"
            ? headers.listIds
            : name === "from"
              ? headers.from
              : name === "to"
                ? headers.to
                : headers.cc;
}

function append(headers: MutableHeaders, name: string, value: string, continuation = false): void {
  const target = headerValues(headers, name);
  if (target === null) return;
  const normalized = value.trim();
  if (utf8Encoder.encode(normalized).byteLength > MAX_HEADER_VALUE_BYTES) {
    throw new Error("inbound-header-value-too-large");
  }
  const bounded = authenticationIdentityHeaderNames.has(name)
    ? redactAuthenticationHeaderLocalParts(normalized)
    : normalized;
  if (continuation) {
    const previous = target.at(-1);
    if (previous === undefined) return;
    const unfolded = `${previous} ${bounded}`;
    if (utf8Encoder.encode(unfolded).byteLength > MAX_HEADER_VALUE_BYTES) {
      throw new Error("inbound-header-value-too-large");
    }
    target[target.length - 1] = unfolded;
    return;
  }
  if (target.length >= MAX_VALUES_PER_HEADER)
    throw new Error("inbound-header-cardinality-exceeded");
  target.push(bounded);
}

/**
 * Keep the domain-bearing authentication projection while removing every
 * address local part before the metadata object can cross the Queue boundary.
 * A bare domain remains a valid input to the RFC 8601 identity-domain parser,
 * so verdict semantics survive without inventing a replacement mailbox.
 */
function redactAuthenticationHeaderLocalParts(value: string): string {
  return value
    .replace(authenticationPropertyMailboxLocalPart, "$1")
    .replace(standaloneMailboxLocalPart, "$1");
}

/**
 * Extracts only bounded header metadata. Direct copies are cancelled after the outer header block;
 * wrappers are cancelled immediately after the embedded message's header block.
 */
export async function extractInboundHeaders(
  stream: ReadableStream<Uint8Array>,
  ingestBudget = new ReceiptIngestBudget(),
  options: { readonly captureStructure?: boolean } = {},
): Promise<ExtractedInboundCopy> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  let buffer = "";
  let headerBytes = 0;
  let state: "outer" | "parts" | "part-headers" | "embedded" = "outer";
  let current = emptyHeaders();
  let outer: ReturnType<typeof freezeHeaders> | null = null;
  let lastName: string | null = null;
  let partIsMessage = false;
  let multipartBoundary: string | null = null;
  let outerContentType: string | null = null;
  let nonMessagePartBytes = 0;
  let extractionDiagnostic = initialInboundExtractionDiagnosticState();
  const outerHeaderNames: string[] = [];
  let embeddedHeaderNames: string[] | null = null;
  let captureStructureComplete = true;

  const captureHeaderName = (name: string): void => {
    if (!options.captureStructure) return;
    const safeName = captureHeaderNames.has(name) ? name : INBOUND_CAPTURE_OTHER_HEADER;
    const target = state === "embedded" ? embeddedHeaderNames : outerHeaderNames;
    if (target === null) return;
    if (target.length >= MAX_CAPTURE_HEADER_NAMES) {
      captureStructureComplete = false;
      return;
    }
    target.push(safeName);
  };

  const result = (
    outerHeaders: ReturnType<typeof freezeHeaders>,
    embeddedHeaders: ReturnType<typeof freezeHeaders> | null,
  ): ExtractedInboundCopy => {
    const extracted: ExtractedInboundCopy = {
      outer: outerHeaders.bounded,
      embedded: embeddedHeaders?.bounded ?? null,
      ...(options.captureStructure && captureStructureComplete
        ? {
            structure: {
              outerHeaderNames,
              embeddedHeaderNames,
              wrapper: embeddedHeaders === null ? "direct" : "multipart-message-rfc822",
            },
          }
        : {}),
    };
    extractedSenderIdentities.set(extracted, {
      outer: outerHeaders.sender,
      embedded: embeddedHeaders?.sender ?? null,
    });
    if (options.captureStructure) {
      captureStructureOutcomes.set(
        extracted,
        captureStructureComplete ? "available" : "header-name-cardinality-exceeded",
      );
    }
    return extracted;
  };

  const updateOuterContentType = (value: string, continuation: boolean): void => {
    const normalized = value.trim();
    const candidate =
      continuation && outerContentType !== null ? `${outerContentType} ${normalized}` : normalized;
    if (utf8Encoder.encode(candidate).byteLength > MAX_HEADER_VALUE_BYTES) {
      throw new Error("inbound-header-value-too-large");
    }
    outerContentType = candidate;
    if (!/^multipart\//i.test(candidate)) return;
    const boundary = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(candidate);
    multipartBoundary = boundary?.[1] ?? boundary?.[2] ?? null;
  };

  const countNonMessageBytes = (rawLine: string): void => {
    nonMessagePartBytes += utf8Encoder.encode(rawLine).byteLength + 2;
    if (nonMessagePartBytes > MAX_NON_MESSAGE_PART_BYTES) {
      throw new Error("inbound-non-message-part-too-large");
    }
  };

  const consumeLine = (rawLine: string): ExtractedInboundCopy | null => {
    extractionDiagnostic = observeInboundExtractionLine(extractionDiagnostic, rawLine, {
      phase: state,
      boundary: multipartBoundary,
    });
    if (utf8Encoder.encode(rawLine).byteLength > MAX_LINE_BYTES) {
      throw new Error("inbound-header-line-too-large");
    }
    if (state === "parts") {
      if (multipartBoundary !== null) {
        const boundaryLine = `--${multipartBoundary}`;
        if (rawLine === boundaryLine) {
          ingestBudget.charge("mimeParts");
          state = "part-headers";
          partIsMessage = false;
          nonMessagePartBytes = 0;
          return null;
        }
        if (rawLine === `${boundaryLine}--`) {
          return result(outer ?? freezeHeaders(emptyHeaders()), null);
        }
      }
      countNonMessageBytes(rawLine);
      return null;
    }
    if (state === "part-headers") {
      if (rawLine === "") {
        if (partIsMessage) {
          state = "embedded";
          current = emptyHeaders();
          lastName = null;
          if (options.captureStructure) embeddedHeaderNames = [];
        } else {
          state = "parts";
          nonMessagePartBytes = 0;
        }
        return null;
      }
      headerBytes += utf8Encoder.encode(rawLine).byteLength + 2;
      if (headerBytes > MAX_HEADER_BYTES) throw new Error("inbound-header-bytes-exceeded");
      ingestBudget.charge("mimeHeaders");
      if (/^content-type\s*:\s*message\/rfc822(?:\s*;|\s*$)/i.test(rawLine)) partIsMessage = true;
      return null;
    }
    if (rawLine === "") {
      const parsed = freezeHeaders(current);
      if (state === "embedded") return result(outer ?? freezeHeaders(emptyHeaders()), parsed);
      outer = parsed;
      if (multipartBoundary === null) return result(outer, null);
      state = "parts";
      return null;
    }
    headerBytes += utf8Encoder.encode(rawLine).byteLength + 2;
    if (headerBytes > MAX_HEADER_BYTES) throw new Error("inbound-header-bytes-exceeded");
    if (/^[ \t]/.test(rawLine) && lastName !== null) {
      if (state === "outer" && lastName === "content-type") {
        updateOuterContentType(rawLine, true);
      }
      append(current, lastName, rawLine, true);
      return null;
    }
    const separator = rawLine.indexOf(":");
    if (separator < 1) {
      lastName = null;
      return null;
    }
    ingestBudget.charge("mimeHeaders");
    lastName = rawLine.slice(0, separator).trim().toLowerCase();
    captureHeaderName(lastName);
    if (state === "outer" && lastName === "content-type") {
      updateOuterContentType(rawLine.slice(separator + 1), false);
    }
    append(current, lastName, rawLine.slice(separator + 1).trim());
    return null;
  };

  try {
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const raw = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        const result = consumeLine(raw);
        if (result !== null) {
          await reader.cancel("inbound headers extracted");
          return result;
        }
        continue;
      }
      if (utf8Encoder.encode(buffer).byteLength > MAX_LINE_BYTES) {
        throw new Error("inbound-header-line-too-large");
      }
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    buffer += decoder.decode();
    if (buffer !== "") {
      const result = consumeLine(buffer.replace(/\r$/, ""));
      if (result !== null) return result;
    }
    return result(outer ?? freezeHeaders(current), null);
  } catch (error) {
    await reader.cancel("inbound extraction rejected").catch(() => undefined);
    attachInboundExtractionDiagnostic(error, diagnosticForError(error, extractionDiagnostic));
    throw error;
  } finally {
    reader.releaseLock();
  }
}
