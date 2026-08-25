import { AuthenticationHeaderError, parseAuthenticationEvidence } from "./authentication-results";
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
    stringArray(value.headers.arcSeals)
  );
}

export async function persistInboundCopyMessage(
  database: InboundEvidenceDatabase,
  message: InboundCopyMessage,
): Promise<void> {
  await writeInboundEvidence(database, message, extractVerdicts(message));
}

export function extractVerdicts(message: InboundCopyMessage): readonly ParsedInboundVerdict[] {
  try {
    const parsed = parseAuthenticationEvidence(
      {
        authenticationResults: message.headers.authenticationResults,
        receivedSpf: message.headers.receivedSpf,
        arcAuthenticationResults: message.headers.arcAuthenticationResults,
        arcSeals: message.headers.arcSeals,
      },
      // Provider-specific tolerance is only safe once a trusted route/config seam supplies it.
      // Header syntax is attacker-controlled and must never select Microsoft or Google mode.
      { dialect: "rfc8601" },
    );
    return parsed.observations.slice(0, 32).map((observation) => ({
      method: observation.method,
      result: observation.result,
      provenance: INBOUND_VERDICT_PROVENANCE,
    }));
  } catch (error: unknown) {
    if (!(error instanceof AuthenticationHeaderError)) throw error;
    return [
      {
        method: "authentication",
        result: "malformed",
        provenance: INBOUND_VERDICT_PROVENANCE,
      },
    ];
  }
}

function stringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length <= 16 && value.every((item) => typeof item === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
