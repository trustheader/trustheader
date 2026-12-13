import type { Finding } from "../shared/types";

export const SMTP_PROBE_CONTRACT_VERSION = "smtp-probe.v1" as const;

export const SMTP_PROBE_HTTP_CONTRACT = {
  method: "POST",
  path: "/v1/smtp/probes",
  requestContentType: "application/json",
  responseContentType: "application/json",
  maximumRequestBytes: 32 * 1024,
} as const;

export const SMTP_PROBE_SECURITY_CONTRACT = {
  authentication: {
    required: true,
    scheme: "signed-request-v1",
    failureMode: "deny",
    replayProtection: "timestamp-and-nonce",
    bodyIntegrity: "required",
    maximumClockSkewSeconds: 60,
  },
  authorization: {
    targetAllowlist: "required",
    tenantScope: "required",
    failureMode: "deny",
  },
  abusePrevention: {
    allowedPorts: [25],
    privateAddressTargets: "deny",
    linkLocalTargets: "deny",
    loopbackTargets: "deny",
    multicastTargets: "deny",
    unspecifiedTargets: "deny",
    dnsRebindingProtection: "resolve-and-pin",
    rateLimit: "required-per-principal-and-target",
    maximumConcurrentProbesPerPrincipal: 4,
    maximumTargetsPerRequest: 1,
    maximumProbeSeconds: 30,
    openRelayTesting: "forbidden",
    arbitraryCommands: "forbidden",
    mailTransactions: "forbidden",
  },
} as const;

/** A probe transport or remote-service failure that leaves live evidence unavailable. */
export class SmtpProbeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmtpProbeUnavailableError";
  }
}

export interface SmtpProbeTargetV1 {
  readonly policyDomain: string;
  readonly mxHost: string;
  readonly port: 25;
}

export interface SmtpProbeTlsaRecordV1 {
  readonly usage: 0 | 1 | 2 | 3;
  readonly selector: 0 | 1;
  readonly matchingType: 0 | 1 | 2;
  readonly associationData: string;
}

export interface SmtpProbeRequestV1 {
  readonly version: typeof SMTP_PROBE_CONTRACT_VERSION;
  readonly requestId: string;
  readonly target: SmtpProbeTargetV1;
  readonly clientHelloName: string;
  readonly tlsaRecords: readonly SmtpProbeTlsaRecordV1[];
}

export interface SmtpProbeFailureV1 {
  readonly code: string;
  readonly detail: string;
  readonly retryable: boolean;
}

export interface SmtpStarttlsResultV1 {
  readonly advertised: boolean;
  readonly negotiated: boolean;
  readonly replyCode: number | null;
  readonly failure: SmtpProbeFailureV1 | null;
}

export interface SmtpPeerCertificateV1 {
  readonly position: number;
  readonly subject: string;
  readonly issuer: string;
  readonly serialNumber: string;
  readonly notBefore: string;
  readonly notAfter: string;
  readonly sha256Fingerprint: string;
  readonly spkiSha256: string;
}

export interface SmtpTlsResultV1 {
  readonly version: string | null;
  readonly cipher: string | null;
  readonly peerNameMatched: boolean | null;
  readonly peerCertificates: readonly SmtpPeerCertificateV1[];
  readonly leafExpiresAt: string | null;
}

export interface SmtpTlsaResultV1 {
  readonly status: "matched" | "not-matched" | "not-evaluated";
  readonly dnssecValidated: boolean;
  readonly matchedRecordIndexes: readonly number[];
  readonly detail: string | null;
}

export interface SmtpProbeResultV1 {
  readonly version: typeof SMTP_PROBE_CONTRACT_VERSION;
  readonly requestId: string;
  readonly target: SmtpProbeTargetV1;
  readonly status: "completed" | "failed";
  readonly startedAt: string;
  readonly completedAt: string;
  readonly starttls: SmtpStarttlsResultV1;
  readonly tls: SmtpTlsResultV1;
  readonly tlsa: SmtpTlsaResultV1;
  readonly error: SmtpProbeFailureV1 | null;
}

export interface SmtpProberClient {
  readonly observeExpiry?: (host: string, expiresAt: string) => void;
  probe(request: SmtpProbeRequestV1): Promise<SmtpProbeResultV1>;
}

export interface SmtpProbeAuthorizationRequest {
  readonly tenantId: string;
  readonly policyDomain: string;
}

export type SmtpProbeAuthorizationDecision =
  | {
      readonly status: "authorized";
      readonly tenantId: string;
      readonly policyDomain: string;
    }
  | { readonly status: "denied" | "unavailable" };

/**
 * Resolves ownership from a trusted tenant-scoped source before any external
 * probe can perform DNS or network activity. The result remains unknown until
 * validated because repository adapters and remote authorities are fallible.
 */
export interface SmtpProbeAuthorizer {
  authorize(request: SmtpProbeAuthorizationRequest): Promise<unknown>;
}

export function smtpProbeUnavailableFinding(checkId: string): Finding {
  return {
    checkId,
    status: "skipped",
    observed: null,
    expected: "A configured external SMTP port-25 prober",
    detail: "Live SMTP probing is not configured; this check was not run.",
  };
}

function smtpProbeAuthorizationFinding(
  checkId: string,
  availability: "denied" | "unavailable",
): Finding {
  return {
    checkId,
    status: "skipped",
    observed: null,
    expected: "Verified tenant ownership of the target policy domain",
    detail:
      availability === "denied"
        ? "Target ownership was not authorized; the live SMTP probe was not run."
        : "Target ownership authorization is unavailable; the live SMTP probe was not run.",
  };
}

export async function runSmtpProbeCheck(input: {
  readonly checkId: string;
  readonly client: SmtpProberClient | null;
  readonly tenantId: string;
  readonly authorizer: SmtpProbeAuthorizer | null;
  readonly request: SmtpProbeRequestV1;
  readonly evaluate: (result: SmtpProbeResultV1) => Promise<Finding>;
}): Promise<Finding> {
  if (input.client === null) {
    return smtpProbeUnavailableFinding(input.checkId);
  }
  if (!isSmtpProbeRequestV1(input.request)) {
    throw new Error("SMTP probe request does not match the frozen contract");
  }
  if (!isNonEmptyString(input.tenantId)) {
    throw new Error("SMTP probe tenant identity is missing or invalid");
  }
  if (input.authorizer === null) {
    return smtpProbeAuthorizationFinding(input.checkId, "unavailable");
  }
  const authorizationRequest = Object.freeze({
    tenantId: input.tenantId,
    policyDomain: input.request.target.policyDomain,
  });
  let authorization: unknown;
  try {
    authorization = await input.authorizer.authorize(authorizationRequest);
  } catch {
    return smtpProbeAuthorizationFinding(input.checkId, "unavailable");
  }
  if (!isSmtpProbeAuthorizationDecision(authorization)) {
    return smtpProbeAuthorizationFinding(input.checkId, "unavailable");
  }
  if (
    authorization.status !== "authorized" ||
    authorization.tenantId !== input.tenantId ||
    authorization.policyDomain.toLowerCase() !== input.request.target.policyDomain.toLowerCase()
  ) {
    return smtpProbeAuthorizationFinding(input.checkId, "denied");
  }
  const result: unknown = await input.client.probe(input.request);
  if (!isSmtpProbeResultV1(result)) {
    throw new Error("SMTP probe result does not match the frozen contract");
  }
  if (
    result.requestId !== input.request.requestId ||
    result.target.mxHost !== input.request.target.mxHost ||
    result.target.policyDomain !== input.request.target.policyDomain ||
    result.tlsa.matchedRecordIndexes.some((index) => index >= input.request.tlsaRecords.length)
  ) {
    throw new Error("SMTP probe result does not match its request");
  }
  if (
    result.status === "completed" &&
    result.starttls.negotiated &&
    result.tls.leafExpiresAt !== null
  ) {
    input.client.observeExpiry?.(result.target.mxHost, result.tls.leafExpiresAt);
  }
  const finding = await input.evaluate(result);
  if (finding.checkId !== input.checkId) {
    throw new Error("SMTP probe check returned a finding for another check");
  }
  return finding;
}

function isSmtpProbeAuthorizationDecision(value: unknown): value is SmtpProbeAuthorizationDecision {
  if (!isRecord(value)) return false;
  if (value.status === "denied" || value.status === "unavailable") return true;
  return (
    value.status === "authorized" &&
    isNonEmptyString(value.tenantId) &&
    isHostname(value.policyDomain)
  );
}

export function isSmtpProbeRequestV1(value: unknown): value is SmtpProbeRequestV1 {
  if (!isRecord(value)) return false;
  return (
    hasExactKeys(value, ["version", "requestId", "target", "clientHelloName", "tlsaRecords"]) &&
    value.version === SMTP_PROBE_CONTRACT_VERSION &&
    isRequestId(value.requestId) &&
    isTarget(value.target) &&
    isHostname(value.clientHelloName) &&
    Array.isArray(value.tlsaRecords) &&
    value.tlsaRecords.length > 0 &&
    value.tlsaRecords.length <= 32 &&
    value.tlsaRecords.every(isTlsaRecord)
  );
}

export function isSmtpProbeResultV1(value: unknown): value is SmtpProbeResultV1 {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      "version",
      "requestId",
      "target",
      "status",
      "startedAt",
      "completedAt",
      "starttls",
      "tls",
      "tlsa",
      "error",
    ]) ||
    value.version !== SMTP_PROBE_CONTRACT_VERSION ||
    !isRequestId(value.requestId) ||
    !isTarget(value.target) ||
    (value.status !== "completed" && value.status !== "failed") ||
    !isOrderedTimestamps(value.startedAt, value.completedAt) ||
    !isStarttlsResult(value.starttls) ||
    !isTlsResult(value.tls) ||
    !isTlsaResult(value.tlsa) ||
    !(value.error === null || isFailure(value.error))
  ) {
    return false;
  }
  if (value.status === "completed" && value.error !== null) return false;
  if (value.status === "failed" && value.error === null) return false;
  if (!value.starttls.negotiated && value.tlsa.status !== "not-evaluated") {
    return false;
  }
  if (value.starttls.negotiated) {
    return (
      value.starttls.advertised &&
      value.tls.version !== null &&
      value.tls.cipher !== null &&
      value.tls.peerNameMatched !== null &&
      value.tls.peerCertificates.length > 0 &&
      value.tls.leafExpiresAt !== null
    );
  }
  return (
    value.tls.version === null &&
    value.tls.cipher === null &&
    value.tls.peerNameMatched === null &&
    value.tls.peerCertificates.length === 0 &&
    value.tls.leafExpiresAt === null
  );
}

function isTarget(value: unknown): value is SmtpProbeTargetV1 {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["policyDomain", "mxHost", "port"]) &&
    isHostname(value.policyDomain) &&
    isHostname(value.mxHost) &&
    value.port === 25
  );
}

function isTlsaRecord(value: unknown): value is SmtpProbeTlsaRecordV1 {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["usage", "selector", "matchingType", "associationData"]) ||
    !isIntegerIn(value.usage, 0, 3) ||
    !isIntegerIn(value.selector, 0, 1) ||
    !isIntegerIn(value.matchingType, 0, 2) ||
    !isEvenHex(value.associationData)
  ) {
    return false;
  }
  if (value.associationData.length > 16 * 1024) return false;
  if (value.matchingType === 1) return value.associationData.length === 64;
  if (value.matchingType === 2) return value.associationData.length === 128;
  return true;
}

function isStarttlsResult(value: unknown): value is SmtpStarttlsResultV1 {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["advertised", "negotiated", "replyCode", "failure"]) &&
    typeof value.advertised === "boolean" &&
    typeof value.negotiated === "boolean" &&
    (value.replyCode === null || isIntegerIn(value.replyCode, 200, 599)) &&
    (value.failure === null || isFailure(value.failure)) &&
    (!value.negotiated || value.failure === null)
  );
}

function isTlsResult(value: unknown): value is SmtpTlsResultV1 {
  if (!isRecord(value) || !Array.isArray(value.peerCertificates)) return false;
  if (
    !hasExactKeys(value, [
      "version",
      "cipher",
      "peerNameMatched",
      "peerCertificates",
      "leafExpiresAt",
    ]) ||
    value.peerCertificates.length > 16
  )
    return false;
  if (
    !(value.version === null || (typeof value.version === "string" && value.version.length > 0)) ||
    !(value.cipher === null || (typeof value.cipher === "string" && value.cipher.length > 0)) ||
    !(value.peerNameMatched === null || typeof value.peerNameMatched === "boolean") ||
    !(value.leafExpiresAt === null || isTimestamp(value.leafExpiresAt))
  ) {
    return false;
  }
  return value.peerCertificates.every(
    (certificate, index) => isCertificate(certificate) && certificate.position === index,
  );
}

function isCertificate(value: unknown): value is SmtpPeerCertificateV1 {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "position",
      "subject",
      "issuer",
      "serialNumber",
      "notBefore",
      "notAfter",
      "sha256Fingerprint",
      "spkiSha256",
    ]) &&
    Number.isSafeInteger(value.position) &&
    typeof value.position === "number" &&
    value.position >= 0 &&
    typeof value.subject === "string" &&
    value.subject.length <= 2048 &&
    typeof value.issuer === "string" &&
    value.issuer.length <= 2048 &&
    typeof value.serialNumber === "string" &&
    value.serialNumber.length > 0 &&
    value.serialNumber.length <= 512 &&
    isOrderedTimestamps(value.notBefore, value.notAfter) &&
    isHexOfLength(value.sha256Fingerprint, 64) &&
    isHexOfLength(value.spkiSha256, 64)
  );
}

function isTlsaResult(value: unknown): value is SmtpTlsaResultV1 {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["status", "dnssecValidated", "matchedRecordIndexes", "detail"]) ||
    (value.status !== "matched" &&
      value.status !== "not-matched" &&
      value.status !== "not-evaluated") ||
    typeof value.dnssecValidated !== "boolean" ||
    !Array.isArray(value.matchedRecordIndexes) ||
    value.matchedRecordIndexes.length > 32 ||
    !value.matchedRecordIndexes.every(
      (index) => typeof index === "number" && Number.isSafeInteger(index) && index >= 0,
    ) ||
    !(value.detail === null || (typeof value.detail === "string" && value.detail.length <= 4096))
  ) {
    return false;
  }
  return (
    value.status !== "matched" || (value.dnssecValidated && value.matchedRecordIndexes.length > 0)
  );
}

function isFailure(value: unknown): value is SmtpProbeFailureV1 {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["code", "detail", "retryable"]) &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    value.code.length <= 128 &&
    typeof value.detail === "string" &&
    value.detail.length <= 4096 &&
    typeof value.retryable === "boolean"
  );
}

function isHostname(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(value)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isOrderedTimestamps(start: unknown, end: unknown): boolean {
  return isTimestamp(start) && isTimestamp(end) && Date.parse(start) <= Date.parse(end);
}

function isEvenHex(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length % 2 === 0 &&
    /^[0-9a-f]+$/iu.test(value)
  );
}

function isHexOfLength(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/iu.test(value);
}

function isIntegerIn(value: unknown, minimum: number, maximum: number): boolean {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}
