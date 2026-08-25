import { ReceiptIngestBudget } from "../budget";
import type { BoundedInboundHeaders, ExtractedInboundCopy } from "./types";

const MAX_HEADER_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const MAX_VALUES_PER_HEADER = 16;
const MAX_VALUE_BYTES = 2 * 1024;

const retainedNames = new Set([
  "from",
  "to",
  "cc",
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
  "arc-seal",
]);

interface MutableHeaders {
  from: string[];
  to: string[];
  cc: string[];
  authenticationResults: string[];
  receivedSpf: string[];
  arcAuthenticationResults: string[];
  arcSeals: string[];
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

function freezeHeaders(headers: MutableHeaders): BoundedInboundHeaders {
  return {
    senderDomain: domains(headers.from)[0] ?? null,
    recipientDomains: domains([...headers.to, ...headers.cc]),
    authenticationResults: headers.authenticationResults,
    receivedSpf: headers.receivedSpf,
    arcAuthenticationResults: headers.arcAuthenticationResults,
    arcSeals: headers.arcSeals,
  };
}

function append(headers: MutableHeaders, name: string, value: string): void {
  if (!retainedNames.has(name)) return;
  const bounded = value.slice(0, MAX_VALUE_BYTES);
  const target =
    name === "authentication-results"
      ? headers.authenticationResults
      : name === "received-spf"
        ? headers.receivedSpf
        : name === "arc-authentication-results"
          ? headers.arcAuthenticationResults
          : name === "arc-seal"
            ? headers.arcSeals
            : name === "from"
              ? headers.from
              : name === "to"
                ? headers.to
                : headers.cc;
  if (target.length >= MAX_VALUES_PER_HEADER)
    throw new Error("inbound-header-cardinality-exceeded");
  target.push(bounded);
}

/**
 * Extracts only bounded header metadata. Direct copies are cancelled after the outer header block;
 * wrappers are cancelled immediately after the embedded message's header block.
 */
export async function extractInboundHeaders(
  stream: ReadableStream<Uint8Array>,
  ingestBudget = new ReceiptIngestBudget(),
): Promise<ExtractedInboundCopy> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  let buffer = "";
  let headerBytes = 0;
  let state: "outer" | "parts" | "part-headers" | "embedded" = "outer";
  let current = emptyHeaders();
  let outer: BoundedInboundHeaders | null = null;
  let lastName: string | null = null;
  let partIsMessage = false;
  let multipartBoundary: string | null = null;

  const consumeLine = (rawLine: string): ExtractedInboundCopy | null => {
    if (rawLine.length > MAX_LINE_BYTES) throw new Error("inbound-header-line-too-large");
    if (state === "parts") {
      if (multipartBoundary !== null && rawLine === `--${multipartBoundary}`) {
        ingestBudget.charge("mimeParts");
        state = "part-headers";
        partIsMessage = false;
      }
      return null;
    }
    if (state === "part-headers") {
      if (rawLine === "") {
        if (partIsMessage) {
          state = "embedded";
          current = emptyHeaders();
          lastName = null;
        } else {
          state = "parts";
        }
        return null;
      }
      headerBytes += new TextEncoder().encode(rawLine).byteLength + 2;
      if (headerBytes > MAX_HEADER_BYTES) throw new Error("inbound-header-bytes-exceeded");
      ingestBudget.charge("mimeHeaders");
      if (/^content-type\s*:\s*message\/rfc822(?:\s*;|\s*$)/i.test(rawLine)) partIsMessage = true;
      return null;
    }
    if (rawLine === "") {
      const parsed = freezeHeaders(current);
      if (state === "embedded")
        return { outer: outer ?? freezeHeaders(emptyHeaders()), embedded: parsed };
      outer = parsed;
      if (multipartBoundary === null) return { outer, embedded: null };
      state = "parts";
      return null;
    }
    headerBytes += new TextEncoder().encode(rawLine).byteLength + 2;
    if (headerBytes > MAX_HEADER_BYTES) throw new Error("inbound-header-bytes-exceeded");
    if (/^[ \t]/.test(rawLine) && lastName !== null) {
      append(current, lastName, rawLine.trim());
      return null;
    }
    const separator = rawLine.indexOf(":");
    if (separator < 1) {
      lastName = null;
      return null;
    }
    ingestBudget.charge("mimeHeaders");
    lastName = rawLine.slice(0, separator).trim().toLowerCase();
    if (
      state === "outer" &&
      lastName === "content-type" &&
      /^\s*multipart\//i.test(rawLine.slice(separator + 1))
    ) {
      const value = rawLine.slice(separator + 1);
      const boundary = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^;\s]{1,70}))/i.exec(value);
      multipartBoundary = boundary?.[1] ?? boundary?.[2] ?? null;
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
      if (buffer.length > MAX_LINE_BYTES) throw new Error("inbound-header-line-too-large");
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
    }
    buffer += decoder.decode();
    if (buffer !== "") {
      const result = consumeLine(buffer.replace(/\r$/, ""));
      if (result !== null) return result;
    }
    return { outer: outer ?? freezeHeaders(current), embedded: null };
  } catch (error) {
    await reader.cancel("inbound extraction rejected").catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
