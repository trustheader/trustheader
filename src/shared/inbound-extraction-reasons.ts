/**
 * The only extraction outcomes which may cross the inbound rejection boundary.
 * Keep this list closed: an arbitrary Error message can contain sender input.
 */
export const INBOUND_EXTRACTION_REJECTION_REASONS = Object.freeze([
  "inbound-header-line-too-large",
  "inbound-header-bytes-exceeded",
  "inbound-header-value-too-large",
  "inbound-header-cardinality-exceeded",
  "inbound-non-message-part-too-large",
  "inbound-discard-bytes-exceeded",
  "cardinality-budget-exceeded",
] as const);

export type InboundExtractionDiagnosticReason =
  (typeof INBOUND_EXTRACTION_REJECTION_REASONS)[number];
