import { ReceiptIngestBudget } from "../budget";
import {
  attachInboundExtractionDiagnostic,
  diagnosticForError,
  initialInboundExtractionDiagnosticState,
  observeInboundExtractionBodyBytes,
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
// Legacy decoded/reencoded UTF-8 line bytes plus two per line, not wire volume.
export const MAX_CUMULATIVE_DISCARDED_BYTES = 8 * 1024 * 1024;
export const MAX_CUMULATIVE_DISCARDED_LINES = 131_072;
export const MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS = 1_000;
export const MAX_DISCARD_READS = 131_072;
// Only the enclosing boundary is traversed. Nested non-message content is opaque.
export const MAX_DISCARD_NESTING_DEPTH = 1;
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
const discardedByteCounts = new WeakMap<object, number>();

/** Canonical-equivalent budget volume; cap + 1 is the saturated rejection sentinel. */
export function takeInboundDiscardedBytes(value: object): number {
  const count = discardedByteCounts.get(value) ?? 0;
  discardedByteCounts.delete(value);
  return count;
}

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
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const lineBuffer = new Uint8Array(MAX_LINE_BYTES + 4);
  let firstLine = true;
  const initialBomBytes = (): number =>
    firstLine && lineBuffer[0] === 0xef && lineBuffer[1] === 0xbb && lineBuffer[2] === 0xbf ? 3 : 0;
  let lineLength = 0;
  let canonicalLineBytes = 0;
  let continuationBytes = 0;
  let scalarBytes = 0;
  let continuationMin = 0x80;
  let continuationMax = 0xbf;
  // Count non-fatal UTF-8 decoding followed by encoding, without constructing
  // a scalar, string, or retained body buffer. An invalid prefix emits one
  // replacement, then its offending byte is processed again as a new lead.
  const countBodyByte = (byte: number): void => {
    if (continuationBytes > 0) {
      if (byte >= continuationMin && byte <= continuationMax) {
        continuationMin = 0x80;
        continuationMax = 0xbf;
        if (--continuationBytes === 0) canonicalLineBytes += scalarBytes;
        return;
      }
      canonicalLineBytes += 3;
      continuationBytes = 0;
    }
    continuationMin = 0x80;
    continuationMax = 0xbf;
    if (byte < 0x80) canonicalLineBytes += 1;
    else if (byte >= 0xc2 && byte <= 0xdf) {
      continuationBytes = 1;
      scalarBytes = 2;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      continuationBytes = 2;
      scalarBytes = 3;
      if (byte === 0xe0) continuationMin = 0xa0;
      if (byte === 0xed) continuationMax = 0x9f;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      continuationBytes = 3;
      scalarBytes = 4;
      if (byte === 0xf0) continuationMin = 0x90;
      if (byte === 0xf4) continuationMax = 0x8f;
    } else canonicalLineBytes += 3;
  };
  let lastByte = -1;
  let boundaryMatches = true;
  let boundaryBytes: Uint8Array = new Uint8Array();
  let discardedBytes = 0;
  let lineDiscardedBytes = 0;
  let discardedLines = 0;
  let discardReads = 0;
  let discardDeadline: number | null = null;
  let discarding = false;
  let cancelStarted = false;
  const cancel = (): void => {
    if (cancelStarted) return;
    cancelStarted = true;
    // Cancellation itself is adversarial. Never make completion depend on it.
    void reader.cancel("inbound extraction complete").catch(() => undefined);
  };
  const checkDeadline = (): void => {
    if (discardDeadline !== null && performance.now() >= discardDeadline) {
      throw new Error("inbound-non-message-part-too-large");
    }
  };
  let headerBytes = 0;
  let state: "outer" | "parts" | "part-headers" | "embedded" = "outer";
  const readingBody = (): boolean => state === "parts";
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
    if (safeName === INBOUND_CAPTURE_OTHER_HEADER && target.at(-1) === safeName) return;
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
    if (discardedBytes > 0) discardedByteCounts.set(extracted, discardedBytes);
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
    boundaryBytes = utf8Encoder.encode(`--${multipartBoundary ?? ""}`);
  };

  const countPendingDiscard = (budgetBytes: number): void => {
    const previous = Math.max(0, nonMessagePartBytes - MAX_NON_MESSAGE_PART_BYTES);
    const excess =
      Math.max(0, nonMessagePartBytes + budgetBytes - MAX_NON_MESSAGE_PART_BYTES) - previous;
    if (excess > 0) {
      discarding = true;
      discardDeadline ??= performance.now() + MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS;
      // One decoded replacement can cross by several budget bytes at once.
      // The closed metric uses cap + 1 as a saturated over-cap sentinel.
      discardedBytes = Math.min(
        discardedBytes + excess - lineDiscardedBytes,
        MAX_CUMULATIVE_DISCARDED_BYTES + 1,
      );
      lineDiscardedBytes = excess;
      if (discardedBytes > MAX_CUMULATIVE_DISCARDED_BYTES)
        throw new Error("inbound-discard-bytes-exceeded");
      checkDeadline();
    }
  };
  const countNonMessageBytes = (budgetBytes: number): void => {
    countPendingDiscard(budgetBytes);
    nonMessagePartBytes += budgetBytes;
    if (lineDiscardedBytes > 0) {
      discardedLines += 1;
      if (discardedLines > MAX_CUMULATIVE_DISCARDED_LINES)
        throw new Error("inbound-non-message-part-too-large");
    }
  };

  const consumeLine = (
    rawLine: string,
    byteLength: number,
    budgetBytes: number,
    isBody: boolean,
  ): ExtractedInboundCopy | null => {
    extractionDiagnostic = isBody
      ? observeInboundExtractionBodyBytes(extractionDiagnostic, budgetBytes)
      : observeInboundExtractionLine(extractionDiagnostic, rawLine, {
          phase: state,
          boundary: multipartBoundary,
          byteLength,
        });
    if (byteLength > MAX_LINE_BYTES) {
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
          discarding = false;
          discardDeadline = null;
          return null;
        }
        if (rawLine === `${boundaryLine}--`) {
          discarding = false;
          discardDeadline = null;
          return result(outer ?? freezeHeaders(emptyHeaders()), null);
        }
      }
      countNonMessageBytes(budgetBytes);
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
      headerBytes += byteLength + 2;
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
    headerBytes += byteLength + 2;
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

  const finishLine = (newlineBytes: number): ExtractedInboundCopy | null => {
    const byteLength = lineLength - (lastByte === 13 ? 1 : 0);
    const isBoundary =
      state === "parts" &&
      boundaryMatches &&
      (byteLength === boundaryBytes.length || byteLength === boundaryBytes.length + 2);
    const isBody = state === "parts" && !isBoundary;
    const canonicalBytes =
      canonicalLineBytes + (continuationBytes > 0 ? 3 : 0) - (lastByte === 13 ? 1 : 0);
    // Body bytes are never decoded, retained, or passed to the line observer.
    const raw = isBody
      ? ""
      : isBoundary
        ? `--${multipartBoundary}${byteLength === boundaryBytes.length + 2 ? "--" : ""}`
        : decoder.decode(lineBuffer.subarray(initialBomBytes(), byteLength));
    firstLine = false;
    const output = consumeLine(
      raw,
      isBody ? canonicalBytes : utf8Encoder.encode(raw).byteLength,
      isBody ? canonicalBytes + 2 : lineLength + newlineBytes,
      isBody,
    );
    lineLength = 0;
    canonicalLineBytes = 0;
    continuationBytes = 0;
    lineDiscardedBytes = 0;
    lastByte = -1;
    boundaryMatches = true;
    return output;
  };

  try {
    while (true) {
      checkDeadline();
      // Empty ready chunks spend work without advancing byte/line counters.
      // This bound does not depend on clocks advancing during CPU-only work.
      if (discardDeadline !== null && ++discardReads > MAX_DISCARD_READS)
        throw new Error("inbound-non-message-part-too-large");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let next: ReadableStreamReadResult<Uint8Array>;
      if (discardDeadline === null) {
        next = await reader.read();
      } else {
        try {
          next = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("inbound-non-message-part-too-large")),
                Math.max(1, (discardDeadline ?? 0) - performance.now()),
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      if (next.done) break;
      for (const byte of next.value) {
        checkDeadline();
        if (byte === 10) {
          const output = finishLine(1);
          if (output !== null) {
            cancel();
            return output;
          }
          continue;
        }
        if (readingBody()) {
          countBodyByte(byte);
          const expected = boundaryBytes[lineLength];
          const suffixPosition = lineLength - boundaryBytes.length;
          boundaryMatches &&=
            expected !== undefined
              ? byte === expected
              : suffixPosition === 0
                ? byte === 45 || byte === 13
                : suffixPosition === 1
                  ? byte === 45 && lastByte === 45
                  : suffixPosition === 2 && byte === 13;
        } else {
          lineBuffer[lineLength] = byte;
        }
        lineLength += 1;
        lastByte = byte;
        if (lineLength - initialBomBytes() > MAX_LINE_BYTES + (byte === 13 ? 1 : 0))
          throw new Error("inbound-header-line-too-large");
        const canonicalBytes = canonicalLineBytes - (byte === 13 ? 1 : 0);
        if (readingBody() && canonicalBytes > MAX_LINE_BYTES)
          throw new Error("inbound-header-line-too-large");
        if (
          readingBody() &&
          !boundaryMatches &&
          nonMessagePartBytes + canonicalBytes > MAX_NON_MESSAGE_PART_BYTES
        ) {
          countPendingDiscard(canonicalBytes);
        }
      }
    }
    if (lineLength > 0) {
      const output = finishLine(0);
      if (output !== null) return output;
    }
    if (discarding) throw new Error("inbound-non-message-part-too-large");
    return result(outer ?? freezeHeaders(current), null);
  } catch (error) {
    cancel();
    if (discardedBytes > 0 && error !== null && typeof error === "object")
      discardedByteCounts.set(error, discardedBytes);
    attachInboundExtractionDiagnostic(error, diagnosticForError(error, extractionDiagnostic));
    throw error;
  } finally {
    // cancel settles pending reads even if the source cancellation never settles.
    cancel();
    reader.releaseLock();
  }
}
