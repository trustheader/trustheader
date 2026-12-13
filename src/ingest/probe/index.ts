import {
  type ProbeAddressStore,
  type ProbeVerdict,
  parseProbeRecipient,
  probeExplanations,
} from "../../features/probe";
import {
  AuthenticationHeaderError,
  parseAuthenticationEvidence,
} from "../inbound/authentication-results";

const MAX_PROBE_HEADER_BYTES = 64 * 1024;
const MAX_PROBE_HEADER_LINES = 128;
const MAX_PROBE_HEADER_VALUE_BYTES = 8 * 1024;
const utf8Encoder = new TextEncoder();

export interface ProbeIngestMessage {
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  setReject?: (reason: string) => void;
}

export async function handleProbeAtIngest(input: {
  readonly message: ProbeIngestMessage;
  readonly reportingDomain: string;
  readonly enabled: boolean;
  readonly store?: ProbeAddressStore;
  readonly now?: () => Date;
}): Promise<boolean> {
  let tokenHash: string | null;
  try {
    tokenHash = await parseProbeRecipient(input.message.to, input.reportingDomain);
  } catch {
    return false;
  }
  if (tokenHash === null) return false;
  if (!input.enabled || input.store === undefined)
    return reject(input.message, "authentication probe is disabled");
  const receivedAt = (input.now ?? (() => new Date()))().toISOString();
  const address = await input.store.findByTokenHash(tokenHash, receivedAt);
  if (address === null)
    return reject(input.message, "authentication probe address is invalid or expired");
  let verdicts: readonly ProbeVerdict[];
  try {
    const headers = await readProbeAuthenticationHeaders(input.message.raw);
    const parsed = parseAuthenticationEvidence(
      { authenticationResults: headers },
      {
        dialect: "rfc8601",
        limits: {
          headerCount: 16,
          headerBytes: MAX_PROBE_HEADER_BYTES,
          resultCount: 32,
          commentDepth: 4,
        },
      },
    );
    verdicts = parsed.observations.slice(0, 32).map((observation) => ({
      method: observation.method,
      result: observation.result,
    }));
  } catch (error) {
    if (!(error instanceof AuthenticationHeaderError) && !isProbeHeaderLimitError(error)) {
      throw error;
    }
    verdicts = [{ method: "authentication", result: "malformed" }];
  }
  await input.store.saveResult({
    tenantId: address.tenantId,
    resultId: crypto.randomUUID(),
    domain: address.domain,
    receivedAt,
    verdicts,
    explanations: probeExplanations(verdicts),
  });
  return true;
}

function isProbeHeaderLimitError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^(?:probe-header-(?:bytes-exceeded|limit-exceeded|cardinality-exceeded))$/u.test(error.message)
  );
}

async function reject(message: ProbeIngestMessage, reason: string): Promise<true> {
  if (message.setReject === undefined) throw new Error("Email runtime did not provide setReject()");
  message.setReject(reason);
  await message.raw.cancel();
  return true;
}

/** Reads only the outer header block, retaining Authentication-Results values and cancelling before body/archive work. */
export async function readProbeAuthenticationHeaders(
  stream: ReadableStream<Uint8Array>,
): Promise<readonly string[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  let headerBytes = 0;
  let lines = 0;
  let pendingLineBytes: Uint8Array = new Uint8Array(0);
  const results: string[] = [];
  let current: string | null = null;
  let finished = false;

  const consumeLine = (rawLineBytes: Uint8Array, hasTrailingNewline: boolean): boolean => {
    let contentEnd = rawLineBytes.byteLength - (hasTrailingNewline ? 1 : 0);
    if (contentEnd > 0 && rawLineBytes[contentEnd - 1] === 0x0d) {
      contentEnd -= 1;
    }
    if (hasTrailingNewline && contentEnd === 0) {
      return true;
    }
    lines += 1;
    if (lines > MAX_PROBE_HEADER_LINES || contentEnd > MAX_PROBE_HEADER_VALUE_BYTES) {
      throw new Error("probe-header-limit-exceeded");
    }
    const line = decoder.decode(rawLineBytes.subarray(0, contentEnd));
    if (/^[ \t]/u.test(line) && current !== null) {
      const unfolded: string = `${current} ${line.trim()}`;
      if (utf8Encoder.encode(unfolded).byteLength > MAX_PROBE_HEADER_VALUE_BYTES) {
        throw new Error("probe-header-limit-exceeded");
      }
      current = unfolded;
      results[results.length - 1] = unfolded;
      return false;
    }
    current = null;
    const separator = line.indexOf(":");
    if (separator < 1) return false;
    if (line.slice(0, separator).trim().toLowerCase() !== "authentication-results") return false;
    if (results.length >= 16) throw new Error("probe-header-cardinality-exceeded");
    current = line.slice(separator + 1).trim();
    results.push(current);
    return false;
  };

  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        finished = true;
        break;
      }
      const chunk = item.value;
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, offset);
        if (newline === -1) {
          const tail = chunk.subarray(offset);
          headerBytes += tail.byteLength;
          if (headerBytes > MAX_PROBE_HEADER_BYTES) {
            throw new Error("probe-header-bytes-exceeded");
          }
          if (pendingLineBytes.byteLength + tail.byteLength > MAX_PROBE_HEADER_VALUE_BYTES + 1) {
            throw new Error("probe-header-limit-exceeded");
          }
          pendingLineBytes = concatBytesPair(pendingLineBytes, tail);
          break;
        }
        const piece = chunk.subarray(offset, newline + 1);
        offset = newline + 1;
        const rawLineBytes =
          pendingLineBytes.byteLength === 0 ? piece : concatBytesPair(pendingLineBytes, piece);
        pendingLineBytes = new Uint8Array(0);
        const isBlankTerminator =
          rawLineBytes.byteLength === 1 ||
          (rawLineBytes.byteLength === 2 && rawLineBytes[0] === 0x0d);
        if (!isBlankTerminator) {
          headerBytes += piece.byteLength;
          if (headerBytes > MAX_PROBE_HEADER_BYTES) {
            throw new Error("probe-header-bytes-exceeded");
          }
        }
        if (consumeLine(rawLineBytes, true)) {
          return results;
        }
      }
    }
    if (pendingLineBytes.byteLength > 0) {
      consumeLine(pendingLineBytes, false);
    }
    return results;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

function concatBytesPair(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return new Uint8Array(right);
  const combined = new Uint8Array(left.byteLength + right.byteLength);
  combined.set(left, 0);
  combined.set(right, left.byteLength);
  return combined;
}
