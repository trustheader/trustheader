// Channel-safe copy only. Raw event evidence stays on the authenticated surface.
const entries: [string, string, string][] = [
  [
    "lockdown-record-drift",
    "Lockdown records changed",
    "Compare the published records with the locked policy.",
  ],
  [
    "lockdown-sending-observed",
    "Mail sent during lockdown",
    "Check the sending source before restoring lockdown.",
  ],
  [
    "dependency-failure",
    "DNS dependency failed",
    "Review the affected dependency and its latest DNS response.",
  ],
  [
    "registration-change",
    "Domain registration changed",
    "Verify the change against the registrar history.",
  ],
  [
    "registration-expiry-approaching",
    "Domain renewal due",
    "Check the renewal date and payment status.",
  ],
  [
    "inbound-spoof-observed",
    "Possible spoof of your domain",
    "Review the receiving server verdict and the claimed sender.",
  ],
  [
    "lookalike-correspondent-observed",
    "Possible lookalike sender",
    "Verify the sender through a known contact route.",
  ],
  [
    "reply-to-mismatch",
    "Reply address differs from sender",
    "Verify the intended recipient before replying.",
  ],
  [
    "first-contact-surge",
    "Unusual volume from new contacts",
    "Review the new correspondents and receiving channels.",
  ],
  [
    "correspondent-posture-regression",
    "Correspondent protection weakened",
    "Compare the latest checks with the previous assessment.",
  ],
  ["dns-record-drift", "DNS records changed", "Compare the DNS snapshots with authorised changes."],
  [
    "assessment-score-regression",
    "Assessment score fell",
    "Review checks that lost points since the previous run.",
  ],
  [
    "unknown-payload-volume-spike",
    "Unrecognised reports increased",
    "Review recent payload classifications in ingest triage.",
  ],
  [
    "ingest-pipeline-health",
    "Ingest pipeline health needs attention",
    "Review failed deliveries in ingest triage.",
  ],
  [
    "ingest-pipeline-quiet",
    "Report intake stopped",
    "Check the reporting address and recent queue receipts.",
  ],
  [
    "dkim-selector-lifecycle",
    "DKIM selector changed",
    "Confirm that the selector change matches the signing rollout.",
  ],
  [
    "dkim-key-age",
    "DKIM key rotation due",
    "Publish a replacement key and switch signing before retirement.",
  ],
  [
    "dkim-weak-key",
    "DKIM key needs attention",
    "Replace short RSA keys and disable test mode after verification.",
  ],
  [
    "mx-tls-expiry",
    "MX TLS certificate renewal due",
    "Renew the certificate and check the chain served by the mail exchanger.",
  ],
  [
    "spf-budget-exhausted",
    "SPF lookup budget exhausted",
    "Review nested includes and redirects to reduce DNS lookups.",
  ],
  ["digest-summary", "Alert digest", "Review the highest severity findings first."],
];
const incidents = new Map(entries.map(([type, title, step]) => [type, { title, step }] as const));

export function incidentCopy(eventType: string, detail?: string | null) {
  const copy = incidents.get(eventType);
  if (!copy || !detail) return copy;
  // Only interpolate validated numbers. The rest of the evidence may be private.
  let data: unknown;
  try {
    data = JSON.parse(detail);
  } catch {
    return copy;
  }
  if (!data || typeof data !== "object") return copy;
  if (
    eventType === "mx-tls-expiry" &&
    "window" in data &&
    (data.window === 7 || data.window === 14 || data.window === 30)
  )
    return { ...copy, title: `MX TLS certificate expires within ${data.window} days` };
  if (
    eventType === "spf-budget-exhausted" &&
    "lookupCount" in data &&
    typeof data.lookupCount === "number" &&
    Number.isSafeInteger(data.lookupCount) &&
    data.lookupCount >= 10
  )
    return { ...copy, title: `SPF uses ${data.lookupCount} of 10 DNS lookups` };
  if (
    eventType === "dkim-key-age" &&
    "days" in data &&
    typeof data.days === "number" &&
    Number.isSafeInteger(data.days) &&
    data.days >= 0
  )
    return { ...copy, title: `DKIM key unchanged for ${data.days} days` };
  if (
    eventType === "dkim-selector-lifecycle" &&
    "state" in data &&
    (data.state === "rotating" || data.state === "retired" || data.state === "revoked")
  )
    return { ...copy, title: `DKIM selector ${data.state}` };
  return copy;
}
