import { SMTP_PROBE_SIGNATURE_HEADERS, signatureInput } from "../assessment/smtp-probe-client";
import type { SecretStoreBinding } from "../security/access";

export const SMTP_PROBE_NONCE_RETENTION_SECONDS = 125;

interface VerifyOptions {
  readonly verifyingIdentities: SecretStoreBinding;
  readonly now?: () => number;
  readonly reserveNonce: (principal: string, nonce: string, expiresAt: number) => Promise<boolean>;
}

export interface SmtpProbePrincipal {
  readonly keyId: string;
  readonly tenantId: string;
}

export async function verifySignedProbeRequest(
  headers: Headers,
  body: Uint8Array,
  options: VerifyOptions,
): Promise<SmtpProbePrincipal> {
  if (headers.get(SMTP_PROBE_SIGNATURE_HEADERS.scheme) !== "signed-request-v1") {
    throw new Error("SMTP probe authentication scheme is invalid");
  }
  const keyId = requiredHeader(headers, SMTP_PROBE_SIGNATURE_HEADERS.keyId);
  const timestamp = requiredHeader(headers, SMTP_PROBE_SIGNATURE_HEADERS.timestamp);
  const nonce = requiredHeader(headers, SMTP_PROBE_SIGNATURE_HEADERS.nonce);
  const signature = decodeBase64Url(
    requiredHeader(headers, SMTP_PROBE_SIGNATURE_HEADERS.signature),
  );
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(keyId)) throw new Error("SMTP probe key id is invalid");
  if (!/^\d{10}$/u.test(timestamp)) throw new Error("SMTP probe timestamp is invalid");
  const timestampSeconds = Number(timestamp);
  const now = options.now?.() ?? Date.now();
  if (Math.abs(timestampSeconds - Math.floor(now / 1000)) > 60) {
    throw new Error("SMTP probe timestamp is outside the allowed window");
  }
  if (decodeBase64Url(nonce).byteLength !== 16) throw new Error("SMTP probe nonce is invalid");
  if (signature.byteLength !== 64) throw new Error("SMTP probe signature is invalid");

  const ring = parseVerifyingIdentityRing(await options.verifyingIdentities.get());
  const identity = Object.hasOwn(ring.keys, keyId) ? ring.keys[keyId] : undefined;
  if (identity === undefined) throw new Error("SMTP probe signing key is unknown");
  const key = await crypto.subtle.importKey("jwk", identity.publicJwk, "Ed25519", false, [
    "verify",
  ]);
  const valid = await crypto.subtle.verify(
    "Ed25519",
    key,
    signature,
    signatureInput({ keyId, timestamp, nonce, body }),
  );
  if (!valid) throw new Error("SMTP probe signature is invalid");
  const reserved = await options.reserveNonce(
    keyId,
    nonce,
    now + SMTP_PROBE_NONCE_RETENTION_SECONDS * 1000,
  );
  if (!reserved) throw new Error("SMTP probe request replay was rejected");
  return Object.freeze({ keyId, tenantId: identity.tenantId });
}

function parseVerifyingIdentityRing(raw: string): {
  readonly keys: Readonly<
    Record<string, { readonly tenantId: string; readonly publicJwk: JsonWebKey }>
  >;
} {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("SMTP probe verifying identities are invalid");
  }
  if (
    !isRecord(value) ||
    value.version !== "smtp-probe-verifying-identities.v1" ||
    !isRecord(value.keys)
  ) {
    throw new Error("SMTP probe verifying identities are invalid");
  }
  const keys: Record<string, { readonly tenantId: string; readonly publicJwk: JsonWebKey }> = {};
  for (const [keyId, identity] of Object.entries(value.keys)) {
    if (
      !isRecord(identity) ||
      typeof identity.tenantId !== "string" ||
      identity.tenantId === "" ||
      !isJsonWebKey(identity.publicJwk)
    ) {
      throw new Error("SMTP probe verifying identities are invalid");
    }
    keys[keyId] = { tenantId: identity.tenantId, publicJwk: identity.publicJwk };
  }
  return { keys };
}

function requiredHeader(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null || value === "") throw new Error(`SMTP probe ${name} header is missing`);
  return value;
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("SMTP probe base64url value is invalid");
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("SMTP probe base64url value is invalid");
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonWebKey(value: unknown): value is JsonWebKey {
  return isRecord(value) && typeof value.kty === "string" && value.kty !== "";
}
