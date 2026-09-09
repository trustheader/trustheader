export const INBOUND_COPY_KIND = "inbound-copy" as const;
export const INBOUND_NOT_ASSESSABLE_KIND = "inbound-not-assessable" as const;
export const INBOUND_VERDICT_PROVENANCE = "unverified-channel" as const;

/** Chosen from the recognised inbound copy shape; channel configuration remains setup metadata. */
export type InboundAuthenticationEvidencePolicy =
  | "rfc8601-only"
  | "rfc8617-arc"
  | "rfc8617-arc-microsoft-365";

export type InboundCopyClassification =
  | "journal-wrapper"
  | "dual-delivery"
  | "outbound-copy"
  | "ordinary-mail";

export interface BoundedInboundHeaders {
  readonly senderDomain: string | null;
  readonly recipientDomains: readonly string[];
  readonly authenticationResults: readonly string[];
  readonly receivedSpf: readonly string[];
  readonly arcAuthenticationResults: readonly string[];
  readonly arcSeals: readonly string[];
  readonly listIdDomains: readonly string[];
}

export type DisplayNameMismatch = "match" | "mismatch" | "no-display-name" | "unassessable";

/** Ephemeral ingest-only identity. It must never cross the Queue boundary. */
export interface InboundSenderIdentity {
  readonly address: string;
  readonly displayName: string | null;
}

/** Metadata-only queue payload. Raw messages, bodies, subjects and address local parts are excluded. */
export interface InboundCopyMessage {
  readonly kind: typeof INBOUND_COPY_KIND;
  readonly receiptId: string;
  readonly tenantId: string;
  /**
   * Trusted receiving-route identity from token resolution. Omission is only
   * accepted while draining pre-v2 Queue bodies and normalizes to null.
   */
  readonly receivingChannelId?: string | null;
  readonly correspondent: {
    readonly senderDomain: string;
    /** Absent only on pre-0064 Queue messages during the additive cutover. */
    readonly envelopeSenderHmac?: string;
    readonly headerFromHmac?: string;
  };
  /** Absent only on pre-0064 Queue messages during the additive cutover. */
  readonly displayNameMismatch?: DisplayNameMismatch;
  readonly receivedAt: string;
  readonly classification: "journal-wrapper" | "dual-delivery";
  readonly headers: BoundedInboundHeaders;
  /**
   * Syntax policy only; ARC remains unverified-channel evidence. Absent on
   * queued pre-policy messages and therefore treated as RFC 8601 only.
   */
  readonly authenticationEvidencePolicy?: InboundAuthenticationEvidencePolicy;
  /**
   * A short-lived, operator-scoped structural capture. It contains header
   * names and MIME shape only; it never contains a header value or identity.
   */
  readonly capture?: InboundCaptureRequest;
  readonly verdictProvenance: typeof INBOUND_VERDICT_PROVENANCE;
}

/**
 * A recognised inbound route whose message cannot supply a qualifying copy.
 * It intentionally contains no observed message fields or derived identity.
 */
export interface InboundNotAssessableMessage {
  readonly kind: typeof INBOUND_NOT_ASSESSABLE_KIND;
  readonly tenantId: string;
  readonly receiptId: string;
  /** See InboundCopyMessage.receivingChannelId. */
  readonly receivingChannelId?: string | null;
  readonly receivedAt: string;
  readonly reason: "no-evaluable-evidence";
}

export type InboundQueueMessage = InboundCopyMessage | InboundNotAssessableMessage;

export interface ParsedInboundVerdict {
  readonly method: string;
  readonly result: string;
  readonly provenance: typeof INBOUND_VERDICT_PROVENANCE;
}

export interface ExtractedInboundCopy {
  readonly outer: BoundedInboundHeaders;
  readonly embedded: BoundedInboundHeaders | null;
  readonly structure?: InboundHeaderStructure;
}

export type InboundApprovedCaptureHeader =
  | "authentication-results"
  | "received-spf"
  | "arc-authentication-results"
  | "arc-seal"
  | "list-id";
export const INBOUND_CAPTURE_OTHER_HEADER = "other-header" as const;

export interface InboundHeaderStructure {
  readonly outerHeaderNames: readonly string[];
  readonly embeddedHeaderNames: readonly string[] | null;
  readonly wrapper: "direct" | "multipart-message-rfc822";
}

export interface InboundCaptureStructure extends InboundHeaderStructure {
  readonly selectedHeaderBoundary: "outer" | "embedded";
  readonly approvedHeaderOrder: readonly InboundApprovedCaptureHeader[];
}

export interface InboundCaptureRequest {
  readonly expiresAt: string;
  readonly structure: InboundCaptureStructure;
}

export interface InboundClassificationResult {
  readonly classification: InboundCopyClassification;
  readonly evidence: BoundedInboundHeaders;
  readonly verdictProvenance: typeof INBOUND_VERDICT_PROVENANCE;
}
