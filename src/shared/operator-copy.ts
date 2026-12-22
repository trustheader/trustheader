/** Operator-facing copy for the console and channel-test email. API and event identities stay unchanged. */
export const recordsCopy = {
  // Previously "returned by the preparation service".
  storedMtasts:
    "This policy is saved. Its contents may already be public wherever the MTA-STS hostname is routed.",
};

const recommendationCopy = new Map([
  [
    "Assessment-backed DMARC policy evidence is not available on this domain detail read.",
    "No DMARC assessment evidence is available for this domain.",
  ],
  [
    "Stored sending-platform evidence does not determine an exact SPF record on this domain detail read.",
    "The available sender evidence does not identify an exact SPF record.",
  ],
  [
    "The engine cannot select a sending-domain record set or no-mail hardening set until the domain posture is known.",
    "Confirm whether this domain sends mail before choosing which DNS records to publish.",
  ],
]);

/** Translate known recommendation wording at the display boundary, preserving other evidence. */
export function recommendationDisplayText(value: string): string {
  return recommendationCopy.get(value) ?? value;
}

export const diagnosticsCopy = {
  // Previously "Payloads with accepted report children" and "Accepted report children".
  itemsWithStoredReports: "Received items with at least one stored report",
  reportsStored: "Individual reports stored",
  // Previously "Standards-shaped, no stored child".
  noStoredReport: "Looked like a report, but none was stored",
};

const alertRuleNames = new Map([
  ["new-sender", "New sender detected"],
  ["compliance-posture-regression", "Compliance regression"],
  ["assessment-regression", "Assessment score dropped"],
  ["dns-drift-policy-downgrade", "DNS records changed or policy weakened"],
  ["failure-spike-delivery-health", "Authentication failures or TLS delivery problems"],
  ["ingest-pipeline-health", "Unexpected report formats or errors"],
  ["ingest-pipeline-quiet", "Incoming reports stopped"],
  ["no-report", "No DMARC aggregate report"],
  ["dkim-selector-health", "DKIM selector health"],
  ["mx-tls-expiry", "MX TLS certificate expiry"],
  ["spf-budget-exhausted", "SPF lookup budget"],
  ["lookalike", "Lookalike certificate"],
  ["bimi-expiry", "BIMI certificate expiry"],
  ["registration-change", "Registration change"],
  ["dependency-failure", "Dependency failure"],
  ["lockdown-drift", "Non-sending DNS protection changed"],
  ["inbound-spoof-observed", "Possible impersonation of your domain"],
  ["correspondent-posture-regression", "Sender’s email security weakened"],
  ["lookalike-correspondent-observed", "Lookalike sender domain detected"],
  ["reply-to-mismatch", "Reply-To domain differs from sender"],
  ["first-contact-surge", "Spike in mail from new senders"],
]);

/** Name a rule without showing a raw ID, including when the console does not recognise it. */
export function alertRuleDisplayName(ruleType: string): string {
  return alertRuleNames.get(ruleType) ?? "Unrecognised alert rule";
}

export const sourceInclusionCopy = {
  label: "Report inclusion",
  heading: "How reports were included",
  // Previously repeated under Sources “Report inclusion origin” counts on each card and address.
  // "Operator-included reports were admitted after review; this does not make their receipt authentic. Unassessed reports have no recorded receipt disposition."
  explanation:
    "Authentically included means the receipt was accepted based on authenticity evidence. Operator included means someone added the report after review; this does not verify the receipt. Unassessed means no receipt assessment was recorded.",
};

/**
 * The one set of words for a source decision. The API returns the same words in lower case.
 * Sentences about these decisions on the Sources page use the same spelling as the labels.
 */
const sourceDecisionLabels = new Map([
  ["uncategorized", "Uncategorized"],
  ["authorized", "Authorized"],
  ["unauthorized", "Unauthorized"],
  ["forwarder", "Forwarder"],
  ["suspicious", "Suspicious"],
]);

export function sourceDecisionLabel(decision: string): string {
  return sourceDecisionLabels.get(decision) ?? "Unrecognised decision";
}

/** What a decision changes. docs/operators/sources.md has the full table. */
export const bulkDecisionEffects = {
  authorized: "New-sender alerts stop for what you authorize.",
  forwarder: "New-sender alerts continue. A forwarder does not block rollout readiness by itself.",
  unauthorized:
    "New-sender alerts continue. A named source marked unauthorized blocks rollout readiness.",
  addressWins: "An address that has its own decision keeps it when you decide on its source.",
};

export const networkSourceCopy = {
  bulkNote:
    "Named only by its network. Its addresses are not authorized with it, so new-sender alerts continue until you authorize each address.",
  explanation:
    "Authorizing this source does not authorize its addresses, so new-sender alerts continue until you authorize each address.",
};

export const rolloutRecordCopy = {
  // Previously "Exact SPF or DKIM record unavailable" with the full warning repeated per address.
  status: "DNS value not available",
  heading: "When a DNS value is not available",
  repeatedDetails: [
    "The exact record is unavailable from stored evidence; obtain it from the sender owner rather than guessing.",
    "Platform guidance is available, but the exact record is not determinable from stored evidence.",
  ],
  explanation:
    "Ask whoever manages the sender for the exact SPF or DKIM value. A sender or platform name alone is not enough to identify a DNS record to publish.",
};

export const channelTestCopy = {
  // Previously "info alert: channel-test" and "Channel test requires review".
  subject: "TrustHeader email delivery channel test",
  heading: "Email delivery channel test",
  message:
    "This is a test of your email delivery channel. It is not an alert and no action is needed.",
};
