import type { ReportAuthenticationProvenance } from "../shared/types";
import type { SenderAuthenticationResult } from "./authenticity";

export interface InboundReportEnvelope {
  readonly envelopeFrom: string;
  readonly envelopeTo: string;
  readonly messageId: string | null;
  readonly receivedAt: string;
}

export interface TrustedAuthenticationEvidence {
  readonly provenance: ReportAuthenticationProvenance | null;
  readonly senderAuthentication: SenderAuthenticationResult;
  readonly spfAligned: boolean | null;
  readonly dkimAligned: boolean | null;
  readonly reasonCode:
    | "email-routing-receipt"
    | "email-routing-receipt-unavailable"
    | "arc-sealed-verdict"
    | "operator-upload";
}

/**
 * Preserve unknown evidence whenever a mailed receipt cannot supply a
 * cryptographically verified ARC verdict. Envelope and Message-ID values are
 * correlation data only and never become trusted provenance by themselves.
 */
export function createEmailRoutingReceiptAuthenticationEvidence(
  envelope: InboundReportEnvelope,
): TrustedAuthenticationEvidence {
  if (!Number.isFinite(Date.parse(envelope.receivedAt))) {
    throw new Error("Email Routing receipt observation time must be RFC 3339.");
  }
  return {
    provenance: null,
    senderAuthentication: "unknown",
    spfAligned: null,
    dkimAligned: null,
    reasonCode: "email-routing-receipt-unavailable",
  };
}

export function createOperatorUploadAuthenticationEvidence(
  observedAt: string,
): TrustedAuthenticationEvidence {
  if (!Number.isFinite(Date.parse(observedAt))) {
    throw new Error("Operator upload observation time must be RFC 3339.");
  }
  return {
    provenance: {
      source: "operator-upload",
      sourceEventId: null,
      observedAt,
    },
    senderAuthentication: "unknown",
    spfAligned: null,
    dkimAligned: null,
    reasonCode: "operator-upload",
  };
}
