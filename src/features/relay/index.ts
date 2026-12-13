import { isDnsName, normalizeDomain, parseRecipientEnvelopeAddress } from "../../ingest/addressing";

export const RELAY_MESSAGE_LIMIT_BYTES = 256 * 1024;

export type RelaySendOutcome =
  | "accepted"
  | "rejected-authentication"
  | "rejected-policy"
  | "rejected-rate-limit"
  | "rejected-size"
  | "delivery-failed"
  | "delivery-uncertain"
  | "delivered";

export type RelayDeliveryFailureReason =
  | "email-configuration-rejected"
  | "email-daily-limit"
  | "email-delivery-failed"
  | "email-provider-unavailable"
  | "email-rate-limited"
  | "email-recipient-not-allowed"
  | "email-recipient-suppressed"
  | "email-sender-not-available"
  | "email-unknown-failure";

export interface RelayCredential {
  readonly tenantId: string;
  readonly credentialId: string;
  readonly secretHash: string;
  readonly fromDomain: string;
  readonly envelopeAllowlist: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly state: "active" | "revoked";
  readonly issuedAt: string;
  readonly revokedAt: string | null;
}

export interface RelayCredentialStore {
  create(credential: RelayCredential, rotatedFromCredentialId?: string): Promise<void>;
  rotate?(credential: RelayCredential, previousCredentialId: string): Promise<boolean>;
  find(tenantId: string, credentialId: string): Promise<RelayCredential | null>;
  findByCredentialId(credentialId: string): Promise<RelayCredential | null>;
  list(tenantId: string): Promise<readonly RelayCredential[]>;
  revoke(tenantId: string, credentialId: string, at: string): Promise<boolean>;
  reserveSend(input: RelaySendAttempt): Promise<boolean>;
  recordSend(input: RelaySendAttempt): Promise<void>;
  completeSend(
    tenantId: string,
    sendId: string,
    outcome: "delivered" | "delivery-failed",
    reason: "delivered" | RelayDeliveryFailureReason,
    at: string,
    providerMessageId: string | null,
  ): Promise<void>;
  recordReportProof(input: RelayReportProof): Promise<void>;
}

/** Durable expected identity for a generated aggregate-report proof. */
export interface RelayReportProof {
  readonly tenantId: string;
  readonly proofId: string;
  readonly sendId: string;
  readonly expectedExternalReportId: string;
  readonly createdAt: string;
}

export interface RelaySendAttempt {
  readonly tenantId: string;
  readonly sendId: string;
  readonly credentialId: string | null;
  readonly fromDomain: string;
  readonly destinationHash: string | null;
  readonly outcome: RelaySendOutcome;
  readonly reason: string;
  readonly createdAt: string;
  readonly rateWindowStart?: string;
  readonly rateLimitPerMinute?: number;
}

export interface RelayMailer {
  /** The fixed platform sender identity; submissions cannot choose its local part. */
  readonly fromAddress: string;
  /** Provider acceptance identifier; not a delivery result or idempotency key. */
  send(input: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<{ readonly messageId: string }>;
}

/** A control-issued message shape. It contains no credential material. */
export interface RelayMailGrant {
  readonly tenantId: string;
  readonly sendId: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export type RelayAdmission =
  | {
      readonly outcome: "accepted";
      readonly sendId: string;
      readonly grant: RelayMailGrant;
    }
  | {
      readonly outcome:
        | "rejected-authentication"
        | "rejected-policy"
        | "rejected-rate-limit"
        | "rejected-size";
      readonly sendId: null;
    };

export interface IssuedRelayCredential {
  readonly credential: RelayCredential;
  /** Capability secret. Return it only from the issuing response; never persist or log it. */
  readonly presentedCredential: string;
}

async function buildRelayCredential(input: {
  readonly tenantId: string;
  readonly fromDomain: string;
  readonly envelopeAllowlist: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly now?: () => Date;
  readonly fillRandom?: (bytes: Uint8Array) => Uint8Array;
}): Promise<IssuedRelayCredential> {
  const fromDomain = requiredDomain(input.fromDomain);
  const envelopeAllowlist = normalizeAllowlist(input.envelopeAllowlist);
  const rateLimitPerMinute = requiredRate(input.rateLimitPerMinute);
  const fillRandom = input.fillRandom ?? ((bytes) => crypto.getRandomValues(bytes));
  const credentialId = hex(fillRandom(new Uint8Array(16)));
  const secret = hex(fillRandom(new Uint8Array(32)));
  if (credentialId.length !== 32 || secret.length !== 64)
    throw new Error("relay credential randomness is invalid");
  const now = (input.now ?? (() => new Date()))().toISOString();
  const credential: RelayCredential = Object.freeze({
    tenantId: requiredTenant(input.tenantId),
    credentialId,
    secretHash: await sha256(secret),
    fromDomain,
    envelopeAllowlist,
    rateLimitPerMinute,
    state: "active",
    issuedAt: now,
    revokedAt: null,
  });
  return { credential, presentedCredential: `relay.${credentialId}.${secret}` };
}

export async function issueRelayCredential(input: {
  readonly store: RelayCredentialStore;
  readonly tenantId: string;
  readonly fromDomain: string;
  readonly envelopeAllowlist: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly now?: () => Date;
  readonly fillRandom?: (bytes: Uint8Array) => Uint8Array;
  readonly rotatedFromCredentialId?: string;
}): Promise<IssuedRelayCredential> {
  const issued = await buildRelayCredential(input);
  await input.store.create(issued.credential, input.rotatedFromCredentialId);
  return issued;
}

export async function rotateRelayCredential(input: {
  readonly store: RelayCredentialStore;
  readonly tenantId: string;
  readonly credentialId: string;
  readonly now?: () => Date;
  readonly fillRandom?: (bytes: Uint8Array) => Uint8Array;
}): Promise<IssuedRelayCredential | null> {
  const previous = await input.store.find(input.tenantId, input.credentialId);
  if (previous === null || previous.state !== "active") return null;
  if (input.store.rotate !== undefined) {
    const issued = await buildRelayCredential({
      tenantId: input.tenantId,
      fromDomain: previous.fromDomain,
      envelopeAllowlist: previous.envelopeAllowlist,
      rateLimitPerMinute: previous.rateLimitPerMinute,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.fillRandom === undefined ? {} : { fillRandom: input.fillRandom }),
    });
    const rotated = await input.store.rotate(issued.credential, previous.credentialId);
    return rotated ? issued : null;
  }
  const issued = await issueRelayCredential({
    ...input,
    fromDomain: previous.fromDomain,
    envelopeAllowlist: previous.envelopeAllowlist,
    rateLimitPerMinute: previous.rateLimitPerMinute,
    rotatedFromCredentialId: previous.credentialId,
  });
  const revoked = await input.store.revoke(
    input.tenantId,
    previous.credentialId,
    issued.credential.issuedAt,
  );
  if (!revoked) throw new Error("relay credential rotation could not revoke its predecessor");
  return issued;
}

export async function submitRelayMessage(input: {
  readonly store: RelayCredentialStore;
  readonly mailer: RelayMailer;
  readonly presentedCredential: string | null;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly now?: () => Date;
}): Promise<{
  readonly outcome: RelaySendOutcome;
  readonly sendId: string | null;
}> {
  const admission = await admitRelayMessage({
    store: input.store,
    presentedCredential: input.presentedCredential,
    from: input.from,
    to: input.to,
    subject: input.subject,
    text: input.text,
    relayFromAddress: input.mailer.fromAddress,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  if (admission.outcome !== "accepted") return admission;
  const now = input.now ?? (() => new Date());
  let providerMessageId: string;
  try {
    const result = await input.mailer.send(admission.grant);
    if (typeof result.messageId !== "string" || result.messageId.trim() === "") {
      return { outcome: "delivery-uncertain", sendId: admission.sendId };
    }
    providerMessageId = result.messageId;
  } catch (error) {
    const failureReason = relayDeliveryFailureReason(error);
    if (!isDefinitiveRelayPreAcceptanceFailure(failureReason)) {
      return { outcome: "delivery-uncertain", sendId: admission.sendId };
    }
    try {
      await input.store.completeSend(
        admission.grant.tenantId,
        admission.sendId,
        "delivery-failed",
        failureReason,
        now().toISOString(),
        null,
      );
    } catch {
      return { outcome: "delivery-uncertain", sendId: admission.sendId };
    }
    return { outcome: "delivery-failed", sendId: admission.sendId };
  }
  try {
    await input.store.completeSend(
      admission.grant.tenantId,
      admission.sendId,
      "delivered",
      "delivered",
      now().toISOString(),
      providerMessageId,
    );
  } catch {
    return { outcome: "delivery-uncertain", sendId: admission.sendId };
  }
  return { outcome: "delivered", sendId: admission.sendId };
}

/**
 * Authenticates and reserves a relay submission without acquiring a sending
 * capability. The relay-control Worker uses this seam before issuing a grant
 * to the only Worker that owns the Email binding.
 */
export async function admitRelayMessage(input: {
  readonly store: RelayCredentialStore;
  readonly presentedCredential: string | null;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly relayFromAddress: string;
  readonly now?: () => Date;
}): Promise<RelayAdmission> {
  const now = input.now ?? (() => new Date());
  const credential = await authenticateRelayCredential(input.store, input.presentedCredential);
  if (credential === null) return { outcome: "rejected-authentication", sendId: null };
  const at = now().toISOString();
  const destinationHash = await sha256(input.to.trim().toLowerCase());
  const rejected = async (
    outcome: Extract<RelaySendOutcome, "rejected-policy" | "rejected-rate-limit" | "rejected-size">,
    reason: string,
  ) => {
    await input.store.recordSend({
      tenantId: credential.tenantId,
      sendId: crypto.randomUUID(),
      credentialId: credential.credentialId,
      fromDomain: credential.fromDomain,
      destinationHash,
      outcome,
      reason,
      createdAt: at,
    });
    return { outcome, sendId: null } as const;
  };
  if (credential.state !== "active") return rejected("rejected-policy", "credential-revoked");
  if (!validSubmission(input, credential))
    return rejected("rejected-policy", "from-or-envelope-not-allowed");
  const configuredSender = parseRecipientEnvelopeAddress(input.relayFromAddress);
  if (configuredSender === null || configuredSender.domain !== credential.fromDomain)
    return rejected("rejected-policy", "configured-sender-not-authorized");
  if (encodedSize(input.subject, input.text) > RELAY_MESSAGE_LIMIT_BYTES)
    return rejected("rejected-size", "message-too-large");
  const sendId = crypto.randomUUID();
  const reserved = await input.store.reserveSend({
    tenantId: credential.tenantId,
    sendId,
    credentialId: credential.credentialId,
    fromDomain: credential.fromDomain,
    destinationHash,
    outcome: "accepted",
    reason: "admitted",
    createdAt: at,
    rateWindowStart: new Date(now().getTime() - 60_000).toISOString(),
    rateLimitPerMinute: credential.rateLimitPerMinute,
  });
  if (!reserved) return rejected("rejected-rate-limit", "credential-rate-limit-exhausted");
  return {
    outcome: "accepted",
    sendId,
    grant: Object.freeze({
      tenantId: credential.tenantId,
      sendId,
      from: `${configuredSender.localPart}@${configuredSender.domain}`,
      to: input.to.trim().toLowerCase(),
      subject: input.subject,
      text: input.text,
    }),
  };
}

/** Internal control-plane authentication; callers never receive the credential record. */
export async function authenticateRelayCredential(
  store: RelayCredentialStore,
  presentedCredential: string | null,
): Promise<RelayCredential | null> {
  const parsed = parsePresentedCredential(presentedCredential);
  if (parsed === null) return null;
  const credential = await store.findByCredentialId(parsed.credentialId);
  if (
    credential === null ||
    !(await equalHashes(credential.secretHash, await sha256(parsed.secret)))
  )
    return null;
  return credential;
}

export function isDefinitiveRelayPreAcceptanceFailure(reason: RelayDeliveryFailureReason): boolean {
  return (
    reason === "email-configuration-rejected" ||
    reason === "email-daily-limit" ||
    reason === "email-rate-limited" ||
    reason === "email-recipient-not-allowed" ||
    reason === "email-recipient-suppressed" ||
    reason === "email-sender-not-available"
  );
}

export function relayDeliveryFailureReason(error: unknown): RelayDeliveryFailureReason {
  const code = emailErrorCode(error);
  if (code === "E_RECIPIENT_NOT_ALLOWED") return "email-recipient-not-allowed";
  if (code === "E_RECIPIENT_SUPPRESSED") return "email-recipient-suppressed";
  if (code === "E_SENDER_NOT_VERIFIED" || code === "E_SENDER_DOMAIN_NOT_AVAILABLE")
    return "email-sender-not-available";
  if (code === "E_RATE_LIMIT_EXCEEDED") return "email-rate-limited";
  if (code === "E_DAILY_LIMIT_EXCEEDED") return "email-daily-limit";
  if (code === "E_DELIVERY_FAILED") return "email-delivery-failed";
  if (code === "E_INTERNAL_SERVER_ERROR") return "email-provider-unavailable";
  if (
    code === "E_VALIDATION_ERROR" ||
    code === "E_FIELD_MISSING" ||
    code === "E_TOO_MANY_RECIPIENTS" ||
    code === "E_TOO_MANY_ATTACHMENTS" ||
    code === "E_CONTENT_TOO_LARGE" ||
    code === "E_HEADER_NOT_ALLOWED" ||
    code === "E_HEADER_USE_API_FIELD" ||
    code === "E_HEADER_VALUE_INVALID" ||
    code === "E_HEADER_VALUE_TOO_LONG" ||
    code === "E_HEADER_NAME_INVALID" ||
    code === "E_HEADERS_TOO_LARGE" ||
    code === "E_HEADERS_TOO_MANY"
  )
    return "email-configuration-rejected";
  return "email-unknown-failure";
}

function emailErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function validSubmission(
  input: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  },
  credential: RelayCredential,
): boolean {
  if (
    typeof input.subject !== "string" ||
    typeof input.text !== "string" ||
    input.subject.length > 998 ||
    /[\r\n]/u.test(input.subject)
  )
    return false;
  const from = parseRecipientEnvelopeAddress(input.from);
  const to = parseRecipientEnvelopeAddress(input.to);
  return (
    from !== null &&
    to !== null &&
    from.domain === credential.fromDomain &&
    credential.envelopeAllowlist.includes(`${to.localPart}@${to.domain}`)
  );
}

function parsePresentedCredential(
  value: string | null,
): { readonly credentialId: string; readonly secret: string } | null {
  const match = /^relay\.([a-f0-9]{32})\.([a-f0-9]{64})$/u.exec(value?.trim() ?? "");
  return match === null ? null : { credentialId: match[1] ?? "", secret: match[2] ?? "" };
}

function normalizeAllowlist(values: readonly string[]): readonly string[] {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16)
    throw new Error("relay envelope allowlist is invalid");
  const parsed = values.map((value) => parseRecipientEnvelopeAddress(value));
  if (parsed.some((value) => value === null))
    throw new Error("relay envelope allowlist is invalid");
  const normalized = [...new Set(parsed.map((value) => `${value?.localPart}@${value?.domain}`))];
  if (normalized.length !== values.length)
    throw new Error("relay envelope allowlist contains duplicates");
  return Object.freeze(normalized);
}

function requiredDomain(value: string): string {
  const normalized = normalizeDomain(value);
  if (!isDnsName(normalized)) throw new Error("relay from domain is invalid");
  return normalized;
}
function requiredTenant(value: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error("relay tenant is invalid");
  return normalized;
}
function requiredRate(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 60)
    throw new Error("relay rate limit is invalid");
  return value;
}
function encodedSize(...values: readonly string[]): number {
  return new TextEncoder().encode(values.join("\n")).byteLength;
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function sha256(value: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
}
async function equalHashes(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?(
      left: ArrayBuffer | ArrayBufferView,
      right: ArrayBuffer | ArrayBufferView,
    ): boolean;
  };
  const [leftHash, rightHash] = await Promise.all([
    subtle.digest("SHA-256", encoder.encode(left)),
    subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  if (subtle.timingSafeEqual !== undefined) {
    return subtle.timingSafeEqual(leftHash, rightHash);
  }

  // Node's Web Crypto test runtime does not yet expose the Workers primitive.
  // Production Workers always take the branch above; this fixed-width
  // fallback keeps local tests compatible without short-circuiting on data.
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = 0;
  for (let index = 0; index < a.byteLength; index += 1)
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
}
