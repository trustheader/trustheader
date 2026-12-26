import { ReceiptIngestBudget } from "../budget";
import { OpaquePartLine } from "./discard-line";
import {
  attachInboundExtractionDiagnostic,
  diagnosticForError,
  type InboundDiscardSubReason,
  initialInboundExtractionDiagnosticState,
  observeInboundExtractionBodyBytes,
  observeInboundExtractionLine,
} from "./extraction-diagnostic";
import { MAX_INBOUND_MESSAGE_ID_LENGTH } from "./original-message";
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
const MAX_VALUES_PER_HEADER = 16;
export const MAX_CAPTURE_HEADER_NAMES = 96;
export const MAX_HEADER_VALUE_BYTES = 4 * 1024;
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
  "arc-seal",
]);
const propertyPrefix = /\b[a-z][a-z0-9-]*((?:\s*\.\s*[a-z][a-z0-9-]*)?\s*=\s*)?/giu;
const mailboxDelimiter = /[\s()<>{}\x5b\x5d,;:"']/gu;
const extractedSenderIdentities = new WeakMap<
  ExtractedInboundCopy,
  { readonly outer: InboundSenderIdentity | null; readonly embedded: InboundSenderIdentity | null }
>();
const extractedMessageIds = new WeakMap<ExtractedInboundCopy, string>();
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

/** One-shot ingest-only handoff for HMAC derivation, never for capture or Queue. */
export function takeExtractedInboundMessageId(extracted: ExtractedInboundCopy): string | null {
  const messageId = extractedMessageIds.get(extracted) ?? null;
  extractedMessageIds.delete(extracted);
  return messageId;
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
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
  "arc-seal",
  "list-id",
]);

interface MutableHeaders {
  replyTo: string[];
  from: string[];
  toDomains: Set<string>;
  ccDomains: Set<string>;
  toCount: number;
  ccCount: number;
  authenticationResults: string[];
  receivedSpf: string[];
  arcAuthenticationResults: string[];
  arcSeals: string[];
  listIds: string[];
  /** Undefined before the first field; null once ambiguous or oversized. */
  messageId: string | null | undefined;
}

function emptyHeaders(): MutableHeaders {
  return {
    replyTo: [],
    from: [],
    toDomains: new Set(),
    ccDomains: new Set(),
    toCount: 0,
    ccCount: 0,
    authenticationResults: [],
    receivedSpf: [],
    arcAuthenticationResults: [],
    arcSeals: [],
    listIds: [],
    messageId: undefined,
  };
}

function collectDomains(value: string, result: Set<string>): void {
  if (result.size >= MAX_VALUES_PER_HEADER) return;
  for (const match of value.matchAll(/@([a-z0-9](?:[a-z0-9.-]*[a-z0-9]))/gi)) {
    const domain = match[1]?.toLowerCase();
    if (domain !== undefined) {
      result.add(domain);
      if (result.size >= MAX_VALUES_PER_HEADER) return;
    }
  }
}

function freezeHeaders(headers: MutableHeaders): {
  readonly bounded: BoundedInboundHeaders;
  readonly sender: ReturnType<typeof parseHeaderFromIdentity>;
  readonly messageId: string | null;
} {
  const sender = headers.from.length === 1 ? parseHeaderFromIdentity(headers.from[0]) : null;
  const reply = headers.replyTo.length === 1 ? parseHeaderFromIdentity(headers.replyTo[0]) : null;
  const domain = reply?.address.split("@")[1];
  const recipientDomains = new Set<string>(headers.toDomains);
  for (const domain of headers.ccDomains) {
    if (recipientDomains.size >= MAX_VALUES_PER_HEADER) break;
    recipientDomains.add(domain);
  }
  return {
    bounded: {
      ...(domain && isDomain(domain) && !reply?.displayName?.includes("@")
        ? { replyToDomain: domain }
        : {}),
      senderDomain: sender?.address.slice(sender.address.lastIndexOf("@") + 1) ?? null,
      recipientDomains: [...recipientDomains],
      authenticationResults: headers.authenticationResults,
      receivedSpf: headers.receivedSpf,
      arcAuthenticationResults: headers.arcAuthenticationResults,
      arcSeals: headers.arcSeals,
      listIdDomains: listIdDomains(headers.listIds),
    },
    sender,
    messageId: headers.messageId ?? null,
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
  if (name === "reply-to") return headers.replyTo;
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
            : headers.from;
}

function append(headers: MutableHeaders, name: string, value: string, continuation = false): void {
  if (name === "message-id") {
    const previous = headers.messageId;
    if (previous === null) return;
    if (
      (!continuation && previous !== undefined) ||
      value.length + (previous?.length ?? 0) > MAX_INBOUND_MESSAGE_ID_LENGTH
    ) {
      headers.messageId = null;
    } else {
      // Continuation lines already start with whitespace. Do not trim non-ASCII
      // characters or remove whitespace inside the identifier to make it eligible.
      headers.messageId = continuation ? `${previous ?? ""}${value}` : value;
    }
    return;
  }
  if (name === "to" || name === "cc") {
    if (!continuation) {
      if (name === "to") {
        if (headers.toCount >= MAX_VALUES_PER_HEADER) {
          throw new Error("inbound-header-cardinality-exceeded");
        }
        headers.toCount += 1;
      } else {
        if (headers.ccCount >= MAX_VALUES_PER_HEADER) {
          throw new Error("inbound-header-cardinality-exceeded");
        }
        headers.ccCount += 1;
      }
    }
    collectDomains(value, name === "to" ? headers.toDomains : headers.ccDomains);
    return;
  }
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
  return stripLocalParts(stripLocalParts(value, propertyPrefix), mailboxDelimiter);
}

function stripLocalParts(value: string, prefix: RegExp): string {
  const bare = /[^\s<>",;()@]+/uy;
  const quoted = /"(?:\\.|[^"\\])*"@/uy;
  let bareEnd = 0;
  let retainedFrom = 0;
  const parts: string[] = [];
  function visit(start: number) {
    let end: number;
    if (value[start] === '"') {
      quoted.lastIndex = start;
      if (!quoted.test(value)) return;
      end = quoted.lastIndex;
    } else {
      // Every suffix of a bare token has the same terminator.
      if (start >= bareEnd) {
        bare.lastIndex = start;
        if (!bare.test(value)) return;
        bareEnd = bare.lastIndex;
      }
      if (value[bareEnd] !== "@") return;
      end = bareEnd + 1;
    }
    parts.push(value.slice(retainedFrom, start));
    retainedFrom = end;
    prefix.lastIndex = end;
  }
  prefix.lastIndex = 0;
  if (prefix === mailboxDelimiter) visit(0);
  for (let match = prefix.exec(value); match; match = prefix.exec(value)) {
    if (prefix === propertyPrefix && match[1] === undefined) continue;
    visit(prefix.lastIndex);
  }
  parts.push(value.slice(retainedFrom));
  return parts.join("");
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
  const bodyLine = new OpaquePartLine();
  let boundaryBytes: Uint8Array = new Uint8Array();
  let discardedBytes = 0;
  let lineDiscardedBytes = 0;
  let discardedLines = 0;
  let discardReads = 0;
  let discardDeadline: number | null = null;
  let discardSubReason: InboundDiscardSubReason | undefined;
  const discardFailure = (
    subReason: InboundDiscardSubReason,
    reason = "inbound-non-message-part-too-large",
  ): Error => {
    discardSubReason = subReason;
    return new Error(reason);
  };
  let cancelStarted = false;
  const cancel = (): void => {
    if (cancelStarted) return;
    cancelStarted = true;
    // Cancellation itself is adversarial. Never make completion depend on it.
    void reader.cancel("inbound extraction complete").catch(() => undefined);
  };
  const checkDeadline = (): void => {
    if (discardDeadline !== null && performance.now() >= discardDeadline) {
      throw discardFailure("deadline-exceeded");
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
  let observedBodyBytes = 0;
  const flushBodyObservation = (): void => {
    if (observedBodyBytes === 0) return;
    extractionDiagnostic = observeInboundExtractionBodyBytes(
      extractionDiagnostic,
      observedBodyBytes,
    );
    observedBodyBytes = 0;
  };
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
    // Do not substitute the wrapper ID when an embedded original has no usable ID.
    const messageId = (embeddedHeaders ?? outerHeaders).messageId;
    if (messageId !== null) extractedMessageIds.set(extracted, messageId);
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
    // Only the enclosing boundary is traversed. Nested non-message content is opaque.
    const boundary = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(candidate);
    multipartBoundary = boundary?.[1] ?? boundary?.[2] ?? null;
    boundaryBytes = utf8Encoder.encode(`--${multipartBoundary ?? ""}`);
  };

  const countPendingDiscard = (budgetBytes: number): void => {
    const previous = Math.max(0, nonMessagePartBytes - MAX_NON_MESSAGE_PART_BYTES);
    const excess =
      Math.max(0, nonMessagePartBytes + budgetBytes - MAX_NON_MESSAGE_PART_BYTES) - previous;
    if (excess > 0) {
      discardDeadline ??= performance.now() + MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS;
      // The closed metric uses cap + 1 as a saturated over-cap sentinel.
      discardedBytes = Math.min(
        discardedBytes + excess - lineDiscardedBytes,
        MAX_CUMULATIVE_DISCARDED_BYTES + 1,
      );
      lineDiscardedBytes = excess;
      if (discardedBytes > MAX_CUMULATIVE_DISCARDED_BYTES)
        throw discardFailure("byte-limit-exceeded", "inbound-discard-bytes-exceeded");
    }
  };
  const countNonMessageBytes = (budgetBytes: number): void => {
    countPendingDiscard(budgetBytes);
    nonMessagePartBytes += budgetBytes;
    if (lineDiscardedBytes > 0) {
      discardedLines += 1;
      if (discardedLines > MAX_CUMULATIVE_DISCARDED_LINES)
        throw discardFailure("line-limit-exceeded");
    }
  };

  const consumeLine = (rawLine: string, byteLength: number): ExtractedInboundCopy | null => {
    flushBodyObservation();
    extractionDiagnostic = observeInboundExtractionLine(extractionDiagnostic, rawLine, {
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
          discardDeadline = null;
          return null;
        }
        if (rawLine === `${boundaryLine}--`) {
          discardDeadline = null;
          return result(outer ?? freezeHeaders(emptyHeaders()), null);
        }
      }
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
    append(current, lastName, rawLine.slice(separator + 1));
    return null;
  };

  const finishHeaderLine = (): ExtractedInboundCopy | null => {
    const byteLength = lineLength - (lineBuffer[lineLength - 1] === 13 ? 1 : 0);
    const rawLine = decoder.decode(lineBuffer.subarray(initialBomBytes(), byteLength));
    firstLine = false;
    lineLength = 0;
    return consumeLine(rawLine, utf8Encoder.encode(rawLine).byteLength);
  };

  const finishBodyLine = (): ExtractedInboundCopy | null => {
    const wireBytes = bodyLine.wireBytes;
    const closing = wireBytes === boundaryBytes.length + 2;
    if (bodyLine.canBeBoundary && (closing || wireBytes === boundaryBytes.length)) {
      // An expired part must not succeed just because the next span is a delimiter.
      checkDeadline();
      bodyLine.reset();
      lineDiscardedBytes = 0;
      return consumeLine(`--${multipartBoundary}${closing ? "--" : ""}`, wireBytes);
    }
    const canonicalBytes = bodyLine.completedCanonicalBytes;
    if (canonicalBytes > MAX_LINE_BYTES)
      throw discardFailure("line-bytes-exceeded", "inbound-header-line-too-large");
    // Count-only observation is batched until the next delimiter or rejection.
    const budgetBytes = canonicalBytes + 2;
    observedBodyBytes += budgetBytes;
    countNonMessageBytes(budgetBytes);
    bodyLine.reset();
    lineDiscardedBytes = 0;
    return null;
  };

  const remainingReadTime = (): number =>
    discardDeadline === null
      ? MAX_NON_MESSAGE_DISCARD_TIMEOUT_MS
      : Math.max(1, discardDeadline - performance.now());

  const scan = (bytes: Uint8Array): ExtractedInboundCopy | null => {
    let view: DataView | undefined;
    let offset = 0;
    while (offset < bytes.length) {
      if (readingBody()) {
        const lf = bytes.indexOf(10, offset);
        // Allow a trailing CR and inspect at most the first byte beyond that allowance.
        const end = Math.min(
          lf === -1 ? bytes.length : lf,
          offset + MAX_LINE_BYTES + 2 - bodyLine.length,
        );
        if (end > offset) {
          view ??= new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          bodyLine.append(bytes, view, offset, end, boundaryBytes);
        }
        if (bodyLine.wireBytes > MAX_LINE_BYTES || bodyLine.canonicalBytes > MAX_LINE_BYTES)
          throw discardFailure("line-bytes-exceeded", "inbound-header-line-too-large");
        if (lf === -1) {
          // Partial lines also spend the discard budget, except while they can still be delimiters.
          if (!bodyLine.canBeBoundary) countPendingDiscard(bodyLine.canonicalBytes);
          return null;
        }
        const output = finishBodyLine();
        if (output !== null) return output;
        offset = lf + 1;
      } else {
        const byte = bytes[offset++] ?? 0;
        if (byte === 10) {
          const output = finishHeaderLine();
          if (output !== null) return output;
        } else {
          lineBuffer[lineLength++] = byte;
          if (lineLength - initialBomBytes() > MAX_LINE_BYTES + (byte === 13 ? 1 : 0))
            throw new Error("inbound-header-line-too-large");
        }
      }
    }
    return null;
  };

  try {
    while (true) {
      checkDeadline();
      const inDiscard = discardDeadline !== null;
      if (inDiscard && ++discardReads > MAX_DISCARD_READS)
        throw discardFailure("read-limit-exceeded");
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, remainingReadTime());
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        // Scan and cancel in the read's own continuation. A race or async wrapper
        // gives the stream time to pull again before we can stop at the header boundary.
        next = await reader.read();
      } finally {
        clearTimeout(timer);
      }
      // Cancellation settles the pending read independently of source cleanup.
      if (timedOut) throw discardFailure(inDiscard ? "deadline-exceeded" : "read-timeout");
      checkDeadline();
      if (next.done) break;
      const bytes = next.value;
      // Empty chunks can spend work without advancing the byte or line ceilings.
      if (!inDiscard && bytes.length === 0 && ++discardReads > MAX_DISCARD_READS)
        throw discardFailure("read-limit-exceeded");
      // Bound native LF searches and the interval between clock checks even
      // when a single read supplies a very large chunk.
      for (let offset = 0; offset < bytes.length; offset += MAX_LINE_BYTES) {
        checkDeadline();
        const output = scan(bytes.subarray(offset, offset + MAX_LINE_BYTES));
        if (output !== null) return output;
      }
    }
    let output: ExtractedInboundCopy | null = null;
    if (readingBody()) {
      if (bodyLine.length > 0) output = finishBodyLine();
    } else if (lineLength > 0) {
      output = finishHeaderLine();
    }
    if (output !== null) return output;
    if (outer !== null && multipartBoundary !== null) throw discardFailure("unclosed-boundary");
    return result(outer ?? freezeHeaders(current), null);
  } catch (error) {
    cancel();
    if (discardedBytes > 0 && error !== null && typeof error === "object")
      discardedByteCounts.set(error, discardedBytes);
    flushBodyObservation();
    attachInboundExtractionDiagnostic(
      error,
      diagnosticForError(error, extractionDiagnostic, discardSubReason),
    );
    throw error;
  } finally {
    // cancel settles pending reads even if the source cancellation never settles.
    cancel();
    reader.releaseLock();
  }
}
