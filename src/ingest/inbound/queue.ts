import { AuthenticationHeaderError, parseAuthenticationEvidence } from "./authentication-results";
import { assertInboundCaptureRequest } from "./capture";
import { type InboundEvidenceDatabase, writeInboundEvidence } from "./repository";
import {
  INBOUND_COPY_KIND,
  INBOUND_VERDICT_PROVENANCE,
  type InboundCopyMessage,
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
    typeof value.correspondent.senderDomain === "string" &&
    typeof value.receivedAt === "string" &&
    (value.classification === "journal-wrapper" || value.classification === "dual-delivery") &&
    value.verdictProvenance === INBOUND_VERDICT_PROVENANCE &&
    (typeof value.headers.senderDomain === "string" || value.headers.senderDomain === null) &&
    stringArray(value.headers.recipientDomains) &&
    stringArray(value.headers.authenticationResults) &&
    stringArray(value.headers.receivedSpf) &&
    stringArray(value.headers.arcAuthenticationResults) &&
    stringArray(value.headers.arcSeals) &&
    (value.authenticationEvidencePolicy === undefined ||
      value.authenticationEvidencePolicy === "rfc8601-only" ||
      value.authenticationEvidencePolicy === "rfc8617-arc") &&
    (value.capture === undefined || captureRequest(value.capture))
  );
}

export async function persistInboundCopyMessage(
  database: InboundEvidenceDatabase,
  message: InboundCopyMessage,
  receiptObserver?: InboundReceiptObserver,
  captureStore?: InboundCaptureStore,
): Promise<void> {
  await writeInboundEvidence(database, message, extractVerdicts(message));
  // Receipt verification means that a qualifying copy made it through the
  // durable evidence write. Admission alone would also count rejected,
  // ordinary-mail, or outbound-copy traffic as a configured route.
  await receiptObserver?.markReceiptObserved(message.tenantId, message.receivedAt);
  if (message.capture !== undefined) {
    await captureStore?.save(message.tenantId, message.receivedAt, message.capture);
  }
}

/**
 * The processor supplies this from the tenant-bound inbound-channel store.
 * It is deliberately called only after a qualifying inbound copy persists.
 */
export interface InboundReceiptObserver {
  markReceiptObserved(tenantId: string, observedAt: string): Promise<void>;
}

export interface InboundCaptureStore {
  save(
    tenantId: string,
    capturedAt: string,
    capture: NonNullable<InboundCopyMessage["capture"]>,
  ): Promise<void>;
}

export function extractVerdicts(message: InboundCopyMessage): readonly ParsedInboundVerdict[] {
  const observations: ParsedInboundVerdict[] = [];
  try {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: message.headers.authenticationResults,
        receivedSpf: message.headers.receivedSpf,
      },
      // Provider-specific tolerance is only safe once a trusted route/config seam supplies it.
      // Header syntax is attacker-controlled and must never select Microsoft or Google mode.
      { dialect: "rfc8601" },
    );
    observations.push(
      ...parsed.observations.map((observation) => ({
        method: observation.method,
        result: observation.result,
        provenance: INBOUND_VERDICT_PROVENANCE,
      })),
    );
  } catch (error: unknown) {
    if (!(error instanceof AuthenticationHeaderError)) throw error;
    observations.push(malformedVerdict());
  }
  for (const value of message.headers.arcAuthenticationResults) {
    try {
      const parsed = parseAuthenticationEvidence(
        { authenticationResults: [], arcAuthenticationResults: [value] },
        {
          dialect: "rfc8601",
          arcAuthenticationResults:
            message.authenticationEvidencePolicy === "rfc8617-arc" ? "rfc8617" : "disabled",
        },
      );
      observations.push(
        ...parsed.observations.map((observation) => ({
          method: observation.method,
          result: observation.result,
          provenance: INBOUND_VERDICT_PROVENANCE,
        })),
      );
    } catch (error: unknown) {
      if (!(error instanceof AuthenticationHeaderError)) throw error;
      observations.push(malformedVerdict());
    }
  }
  return observations.slice(0, 32);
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
