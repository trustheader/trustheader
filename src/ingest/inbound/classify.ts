import {
  type ExtractedInboundCopy,
  INBOUND_VERDICT_PROVENANCE,
  type InboundClassificationResult,
} from "./types";

export function classifyInboundCopy(
  extracted: ExtractedInboundCopy,
  tenantDomains: ReadonlySet<string>,
  reportingDomains: ReadonlySet<string>,
): InboundClassificationResult {
  const evidence = extracted.embedded ?? extracted.outer;
  const senderIsTenant =
    evidence.senderDomain !== null && tenantDomains.has(evidence.senderDomain.toLowerCase());
  const hasExternalRecipient = evidence.recipientDomains.some(
    (domain) => !tenantDomains.has(domain.toLowerCase()),
  );

  if (senderIsTenant && hasExternalRecipient) {
    return {
      classification: "outbound-copy",
      evidence,
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
  }
  if (extracted.embedded !== null) {
    return {
      classification: "journal-wrapper",
      evidence,
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
  }
  const hasOriginalRecipient = evidence.recipientDomains.some(
    (domain) => !reportingDomains.has(domain.toLowerCase()),
  );
  return {
    classification: hasOriginalRecipient ? "dual-delivery" : "ordinary-mail",
    evidence,
    verdictProvenance: INBOUND_VERDICT_PROVENANCE,
  };
}
