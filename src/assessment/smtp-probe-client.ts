import type { SecretStoreBinding } from "../security/access";
import {
  isSmtpProbeRequestV1,
  isSmtpProbeResultV1,
  SmtpProbeUnavailableError,
  SMTP_PROBE_HTTP_CONTRACT,
  SMTP_PROBE_SECURITY_CONTRACT,
  type SmtpProbeRequestV1,
  type SmtpProbeResultV1,
  type SmtpProberClient,
} from "./prober";

export const SMTP_PROBE_SIGNATURE_HEADERS = {
  scheme: "x-smtp-probe-auth",
  keyId: "x-smtp-probe-key-id",
  timestamp: "x-smtp-probe-timestamp",
  nonce: "x-smtp-probe-nonce",
  signature: "x-smtp-probe-signature",
} as const;

export const SMTP_PROBE_MAXIMUM_RESPONSE_BYTES = 64 * 1024;

/**
 * Typed unavailable error returned when the SMTP probe gateway rejects target
 * authorization (403 target-not-authorized), which commonly indicates cache
 * skew between the assessment worker's cached DNS and the gateway's fresh DNS.
 */
export class SmtpProbeStaleTargetError extends SmtpProbeUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "SmtpProbeStaleTargetError";
  }
}

interface SigningIdentityRing {
  readonly version: "smtp-probe-signing-identities.v1";
  readonly activeKeyId: string;
  readonly keys: Readonly<
    Record<string, { readonly tenantId: string; readonly privateJwk: JsonWebKey }>
  >;
}

export interface SignedSmtpProberClientOptions {
  readonly service: Pick<Fetcher, "fetch">;
  readonly signingIdentities: SecretStoreBinding;
  readonly tenantId: string;
  readonly now?: () => number;
  readonly nonce?: () => Uint8Array;
  readonly signal?: AbortSignal;
  /** Runtime deadline factory; injectable only for deterministic focused tests. */
  readonly timeoutSignal?: () => AbortSignal;
}

export function createSignedSmtpProberClient(
  options: SignedSmtpProberClientOptions,
): SmtpProberClient {
  return {
    async probe(request: SmtpProbeRequestV1): Promise<SmtpProbeResultV1> {
      if (!isSmtpProbeRequestV1(request)) throw new Error("SMTP probe request is invalid");
      const body = new TextEncoder().encode(JSON.stringify(request));
      if (body.byteLength > SMTP_PROBE_HTTP_CONTRACT.maximumRequestBytes) {
        throw new Error("SMTP probe request exceeds the maximum size");
      }
      const ring = parseSigningIdentityRing(await options.signingIdentities.get());
      const identity = ring.keys[ring.activeKeyId];
      if (identity === undefined || identity.tenantId !== options.tenantId) {
        throw new Error("SMTP probe signing identity is unavailable for this tenant");
      }
      const timestamp = String(Math.floor((options.now?.() ?? Date.now()) / 1000));
      const nonceBytes = options.nonce?.() ?? crypto.getRandomValues(new Uint8Array(16));
      if (nonceBytes.byteLength !== 16) throw new Error("SMTP probe nonce must be 128 bits");
      const nonce = encodeBase64Url(nonceBytes);
      const key = await crypto.subtle.importKey("jwk", identity.privateJwk, "Ed25519", false, [
        "sign",
      ]);
      const signature = await crypto.subtle.sign(
        "Ed25519",
        key,
        signatureInput({ keyId: ring.activeKeyId, timestamp, nonce, body }),
      );
      const internalSignal =
        options.timeoutSignal?.() ??
        AbortSignal.timeout(
          (SMTP_PROBE_SECURITY_CONTRACT.abusePrevention.maximumProbeSeconds + 5) * 1000,
        );
      const signal =
        options.signal === undefined
          ? internalSignal
          : AbortSignal.any([options.signal, internalSignal]);
      let response: Response;
      try {
        response = await options.service.fetch(
          new Request(`https://smtp-probe.internal${SMTP_PROBE_HTTP_CONTRACT.path}`, {
            method: SMTP_PROBE_HTTP_CONTRACT.method,
            headers: {
              "content-type": SMTP_PROBE_HTTP_CONTRACT.requestContentType,
              accept: SMTP_PROBE_HTTP_CONTRACT.responseContentType,
              [SMTP_PROBE_SIGNATURE_HEADERS.scheme]: "signed-request-v1",
              [SMTP_PROBE_SIGNATURE_HEADERS.keyId]: ring.activeKeyId,
              [SMTP_PROBE_SIGNATURE_HEADERS.timestamp]: timestamp,
              [SMTP_PROBE_SIGNATURE_HEADERS.nonce]: nonce,
              [SMTP_PROBE_SIGNATURE_HEADERS.signature]: encodeBase64Url(new Uint8Array(signature)),
            },
            body,
            signal,
          }),
        );
      } catch {
        throw new SmtpProbeUnavailableError("SMTP probe service is unavailable");
      }
      if (response.status === 429 || response.status >= 500) {
        throw new SmtpProbeUnavailableError(
          `SMTP probe service is unavailable (${String(response.status)})`,
        );
      }
      const responseBody = await readBoundedBody(response, SMTP_PROBE_MAXIMUM_RESPONSE_BYTES);
      if (response.status === 403 && isTargetNotAuthorizedBody(responseBody)) {
        throw new SmtpProbeStaleTargetError(
          "SMTP probe target authorization did not match current DNS (403 target-not-authorized)",
        );
      }
      if (!response.ok)
        throw new Error(`SMTP probe service rejected the request (${String(response.status)})`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(responseBody),
        );
      } catch {
        throw new Error("SMTP probe response is not valid JSON");
      }
      if (!isSmtpProbeResultV1(parsed))
        throw new Error("SMTP probe response does not match the contract");
      return parsed;
    },
  };
}

export function signatureInput(input: {
  readonly keyId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly body: Uint8Array;
}): Uint8Array {
  const prefix = new TextEncoder().encode(
    `signed-request-v1\nPOST\n/v1/smtp/probes\napplication/json\n${input.keyId}\n${input.timestamp}\n${input.nonce}\n`,
  );
  const result = new Uint8Array(prefix.byteLength + input.body.byteLength);
  result.set(prefix);
  result.set(input.body, prefix.byteLength);
  return result;
}

function parseSigningIdentityRing(raw: string): SigningIdentityRing {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("SMTP probe signing identities are invalid");
  }
  if (
    !isRecord(value) ||
    value.version !== "smtp-probe-signing-identities.v1" ||
    typeof value.activeKeyId !== "string" ||
    !isRecord(value.keys)
  ) {
    throw new Error("SMTP probe signing identities are invalid");
  }
  const keys: Record<string, { readonly tenantId: string; readonly privateJwk: JsonWebKey }> = {};
  for (const [keyId, identity] of Object.entries(value.keys)) {
    if (
      !isRecord(identity) ||
      typeof identity.tenantId !== "string" ||
      !isJsonWebKey(identity.privateJwk)
    ) {
      throw new Error("SMTP probe signing identities are invalid");
    }
    keys[keyId] = { tenantId: identity.tenantId, privateJwk: identity.privateJwk };
  }
  return {
    version: "smtp-probe-signing-identities.v1",
    activeKeyId: value.activeKeyId,
    keys,
  };
}

async function readBoundedBody(response: Response, maximum: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximum)
    throw new Error("SMTP probe response exceeds the maximum size");
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maximum) {
      await reader.cancel();
      throw new Error("SMTP probe response exceeds the maximum size");
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonWebKey(value: unknown): value is JsonWebKey {
  return isRecord(value) && typeof value.kty === "string" && value.kty !== "";
}

function isTargetNotAuthorizedBody(bytes: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    return (
      isRecord(parsed) && isRecord(parsed.error) && parsed.error.code === "target-not-authorized"
    );
  } catch {
    return false;
  }
}
