import { isInboundCorrespondentDomain } from "./addressing";
import {
  AuthenticationHeaderError,
  DEFAULT_AUTHENTICATION_HEADER_LIMITS,
  type ParsedAuthenticationEvidence,
  parseAuthenticationEvidence,
  plainAuthenticationResultsDialect,
} from "./authentication-results";
import { assertInboundCaptureRequest } from "./capture";
import { type InboundEvidenceDatabase, writeInboundEvidence } from "./repository";
import { isInboundSenderHmac } from "./sender-evidence";
import {
  INBOUND_COPY_KIND,
  INBOUND_NOT_ASSESSABLE_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
  type InboundNotAssessableMessage,
  type ParsedInboundVerdict,
} from "./types";

export function isInboundCopyMessage(value: unknown): value is InboundCopyMessage {
  if (!isRecord(value) || value.kind !== INBOUND_COPY_KIND || !isRecord(value.correspondent)) {
    return false;
  }
  if (!isRecord(value.headers)) return false;
  return (
    typeof value.receiptId === "string" &&
    typeof value.tenantId === "string" &&
    isReceivingChannelId(value.receivingChannelId) &&
    typeof value.correspondent.senderDomain === "string" &&
    ((value.correspondent.envelopeSenderHmac === undefined &&
      value.correspondent.headerFromHmac === undefined) ||
      (isInboundSenderHmac(value.correspondent.envelopeSenderHmac) &&
        isInboundSenderHmac(value.correspondent.headerFromHmac))) &&
    (value.displayNameMismatch === undefined ||
      value.displayNameMismatch === "match" ||
      value.displayNameMismatch === "mismatch" ||
      value.displayNameMismatch === "no-display-name" ||
      value.displayNameMismatch === "unassessable") &&
    typeof value.receivedAt === "string" &&
    (value.classification === "journal-wrapper" || value.classification === "dual-delivery") &&
    value.verdictProvenance === INBOUND_VERDICT_PROVENANCE &&
    (typeof value.headers.senderDomain === "string" || value.headers.senderDomain === null) &&
    (value.headers.replyToDomain === undefined ||
      (typeof value.headers.replyToDomain === "string" &&
        isInboundCorrespondentDomain(value.headers.replyToDomain))) &&
    stringArray(value.headers.recipientDomains) &&
    stringArray(value.headers.authenticationResults) &&
    stringArray(value.headers.receivedSpf) &&
    stringArray(value.headers.arcAuthenticationResults) &&
    stringArray(value.headers.arcSeals) &&
    (value.authenticationEvidencePolicy === undefined ||
      value.authenticationEvidencePolicy === "rfc8601-only" ||
      value.authenticationEvidencePolicy === "rfc8617-arc" ||
      value.authenticationEvidencePolicy === "rfc8617-arc-microsoft-365") &&
    (value.capture === undefined || captureRequest(value.capture))
  );
}

/** Reject any message field beyond the fixed no-content non-assessable contract. */
export function isInboundNotAssessableMessage(
  value: unknown,
): value is InboundNotAssessableMessage {
  if (!isRecord(value) || value.kind !== INBOUND_NOT_ASSESSABLE_KIND) return false;
  return (
    typeof value.tenantId === "string" &&
    typeof value.receiptId === "string" &&
    isReceivingChannelId(value.receivingChannelId) &&
    validTimestamp(value.receivedAt) &&
    value.reason === "no-evaluable-evidence" &&
    Object.keys(value).every(
      (key) =>
        key === "kind" ||
        key === "tenantId" ||
        key === "receiptId" ||
        key === "receivingChannelId" ||
        key === "receivedAt" ||
        key === "reason",
    )
  );
}

export async function persistInboundCopyMessage(
  database: InboundEvidenceDatabase,
  message: InboundCopyMessage,
  receiptObserver?: InboundReceiptObserver,
  captureStore?: InboundCaptureStore,
): Promise<void> {
  // Fixed booleans/stages only: never log the hostile queue payload or identities.
  console.log(
    JSON.stringify({
      event: "inbound-capture-queue-observation",
      capturePresent: message.capture !== undefined,
    }),
  );
  await writeInboundEvidence(database, message, extractVerdicts(message));
  if (message.capture !== undefined) capturePersistenceStage("evidence-persisted");
  // Receipt verification means that a qualifying copy made it through the
  // durable evidence write. Admission alone would also count rejected,
  // ordinary-mail, or outbound-copy traffic as a configured route.
  let receiptObserved = false;
  if (receiptObserver !== undefined) {
    await receiptObserver.markReceiptObserved(
      message.tenantId,
      message.receivingChannelId,
      message.receivedAt,
    );
    receiptObserved = true;
  }
  if (message.capture !== undefined) {
    capturePersistenceStage(
      receiptObserved
        ? "receipt-observed"
        : receiptObserver === undefined
          ? "receipt-observer-absent"
          : "receipt-observation-unattributed",
    );
    capturePersistenceStage(
      captureStore === undefined ? "capture-store-absent" : "capture-save-started",
    );
    await captureStore?.save(message.tenantId, message.receivedAt, message.capture);
  }
}

function capturePersistenceStage(
  stage:
    | "evidence-persisted"
    | "receipt-observer-absent"
    | "receipt-observation-unattributed"
    | "receipt-observed"
    | "capture-store-absent"
    | "capture-save-started",
): void {
  console.log(JSON.stringify({ event: "inbound-capture-persistence-stage", stage }));
}

/**
 * The processor supplies this from the tenant-bound inbound-channel store.
 * It is deliberately called only after a qualifying inbound copy persists.
 */
export interface InboundReceiptObserver {
  markReceiptObserved(tenantId: string, channelId: string, observedAt: string): Promise<void>;
}

export interface InboundAuthenticationParse {
  readonly evidence: ParsedAuthenticationEvidence;
  /** Number of header groups that were explicitly retained as malformed. */
  readonly malformedCount: number;
}

export interface InboundCaptureStore {
  save(
    tenantId: string,
    capturedAt: string,
    capture: NonNullable<InboundCopyMessage["capture"]>,
  ): Promise<void>;
}

/**
 * Parse each retained header source independently. A malformed plain header
 * must not discard a valid ARC set (or vice versa), while every rejected
 * source remains visible to the persisted verdict projection as malformed.
 */
export function parseInboundAuthenticationEvidence(
  message: InboundCopyMessage,
): InboundAuthenticationParse {
  const observations: ParsedAuthenticationEvidence["observations"][number][] = [];
  let arcExplanation: ParsedAuthenticationEvidence["arcExplanation"] = null;
  let malformedCount = 0;
  let headerCount = 0;
  let headerBytes = 0;
  let resultCount = 0;
  const encoder = new TextEncoder();

  const admitHeader = (value: string): boolean => {
    const bytes = encoder.encode(value).byteLength;
    if (
      headerCount + 1 > DEFAULT_AUTHENTICATION_HEADER_LIMITS.headerCount ||
      headerBytes + bytes > DEFAULT_AUTHENTICATION_HEADER_LIMITS.headerBytes
    ) {
      malformedCount += 1;
      return false;
    }
    headerCount += 1;
    headerBytes += bytes;
    return true;
  };

  const parse = (
    input: Parameters<typeof parseAuthenticationEvidence>[0],
    options: Parameters<typeof parseAuthenticationEvidence>[1],
  ): ParsedAuthenticationEvidence | null => {
    try {
      const parsed = parseAuthenticationEvidence(input, options);
      if (
        resultCount + parsed.observations.length >
        DEFAULT_AUTHENTICATION_HEADER_LIMITS.resultCount
      ) {
        malformedCount += 1;
        return null;
      }
      resultCount += parsed.observations.length;
      return parsed;
    } catch (error: unknown) {
      if (!(error instanceof AuthenticationHeaderError)) throw error;
      malformedCount += 1;
      return null;
    }
  };

  for (const value of message.headers.authenticationResults) {
    if (!admitHeader(value)) continue;
    const standard = parse(
      { authenticationResults: [value] },
      {
        dialect: plainAuthenticationResultsDialect(value, message.authenticationEvidencePolicy),
      },
    );
    if (standard !== null) observations.push(...standard.observations);
  }

  for (const value of message.headers.receivedSpf) {
    if (!admitHeader(value)) continue;
    const receivedSpf = parse(
      { authenticationResults: [], receivedSpf: [value] },
      { dialect: "rfc8601" },
    );
    if (receivedSpf !== null) observations.push(...receivedSpf.observations);
  }

  for (const value of message.headers.arcAuthenticationResults) {
    if (!admitHeader(value)) continue;
    const arc = parse(
      { authenticationResults: [], arcAuthenticationResults: [value] },
      {
        dialect: "rfc8601",
        arcAuthenticationResults:
          message.authenticationEvidencePolicy === "rfc8617-arc-microsoft-365"
            ? "rfc8617-microsoft-365"
            : message.authenticationEvidencePolicy === "rfc8617-arc"
              ? "rfc8617"
              : "disabled",
      },
    );
    if (arc !== null) {
      observations.push(...arc.observations);
      arcExplanation ??= arc.arcExplanation;
    }
  }

  const admittedArcSeals = message.headers.arcSeals.filter(admitHeader);
  if (admittedArcSeals.length > 0 && admittedArcSeals.length === message.headers.arcSeals.length) {
    const seals = parse(
      {
        authenticationResults: [],
        arcAuthenticationResults: [],
        arcSeals: admittedArcSeals,
      },
      { dialect: "rfc8601" },
    );
    if (seals !== null) arcExplanation ??= seals.arcExplanation;
  }

  return {
    evidence: { observations, arcExplanation },
    malformedCount,
  };
}

export function extractVerdicts(message: InboundCopyMessage): readonly ParsedInboundVerdict[] {
  const parsed = parseInboundAuthenticationEvidence(message);
  const malformed = Array.from({ length: Math.min(parsed.malformedCount, 32) }, malformedVerdict);
  return [
    ...parsed.evidence.observations.slice(0, 32 - malformed.length).map((observation) => ({
      method: observation.method,
      result: observation.result,
      provenance: INBOUND_VERDICT_PROVENANCE,
    })),
    ...malformed,
  ];
}

function malformedVerdict(): ParsedInboundVerdict {
  return {
    method: "authentication",
    result: "malformed",
    provenance: INBOUND_VERDICT_PROVENANCE,
  };
}

function stringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length <= 16 && value.every((item) => typeof item === "string")
  );
}

function captureRequest(value: unknown): boolean {
  try {
    assertInboundCaptureRequest(value);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isReceivingChannelId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
}
