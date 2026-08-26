export const INBOUND_COPY_KIND = "inbound-copy" as const;
export const INBOUND_VERDICT_PROVENANCE = "unverified-channel" as const;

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

/** Metadata-only queue payload. Raw messages, bodies, subjects and address local parts are excluded. */
export interface InboundCopyMessage {
  readonly kind: typeof INBOUND_COPY_KIND;
  readonly receiptId: string;
  readonly tenantId: string;
  readonly correspondent: { readonly senderDomain: string };
  readonly receivedAt: string;
  readonly classification: "journal-wrapper" | "dual-delivery";
  readonly headers: BoundedInboundHeaders;
  readonly verdictProvenance: typeof INBOUND_VERDICT_PROVENANCE;
}

export interface ParsedInboundVerdict {
  readonly method: string;
  readonly result: string;
  readonly provenance: typeof INBOUND_VERDICT_PROVENANCE;
}

export interface ExtractedInboundCopy {
  readonly outer: BoundedInboundHeaders;
  readonly embedded: BoundedInboundHeaders | null;
}

export interface InboundClassificationResult {
  readonly classification: InboundCopyClassification;
  readonly evidence: BoundedInboundHeaders;
  readonly verdictProvenance: typeof INBOUND_VERDICT_PROVENANCE;
}
