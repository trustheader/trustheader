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
  let source = "";
  let bytes = 0;
  let lines = 0;
  const results: string[] = [];
  let current: string | null = null;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > MAX_PROBE_HEADER_BYTES) throw new Error("probe-header-bytes-exceeded");
      source += decoder.decode(item.value, { stream: true });
      for (let newline = source.indexOf("\n"); newline >= 0; newline = source.indexOf("\n")) {
        const line = source.slice(0, newline).replace(/\r$/u, "");
        source = source.slice(newline + 1);
        lines += 1;
        if (
          lines > MAX_PROBE_HEADER_LINES ||
          new TextEncoder().encode(line).byteLength > MAX_PROBE_HEADER_VALUE_BYTES
        )
          throw new Error("probe-header-limit-exceeded");
        if (line === "") return results;
        if (/^[ \t]/u.test(line) && current !== null) {
          const unfolded: string = `${current} ${line.trim()}`;
          if (new TextEncoder().encode(unfolded).byteLength > MAX_PROBE_HEADER_VALUE_BYTES)
            throw new Error("probe-header-limit-exceeded");
          current = unfolded;
          results[results.length - 1] = unfolded;
          continue;
        }
        current = null;
        const separator = line.indexOf(":");
        if (separator < 1) continue;
        if (line.slice(0, separator).trim().toLowerCase() !== "authentication-results") continue;
        if (results.length >= 16) throw new Error("probe-header-cardinality-exceeded");
        current = line.slice(separator + 1).trim();
        results.push(current);
      }
    }
    return results;
  } finally {
    await reader.cancel();
  }
}
