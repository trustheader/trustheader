import { formatOperatorTimestamp } from "../presentation.jsx";

export const modeDetails = {
  central: {
    name: "Central routing",
    detail:
      "Uses a per-domain report token at the reporting domain. It centralises routing while keeping each monitored domain distinct.",
  },
  "per-zone": {
    name: "Per-domain routing",
    detail:
      "Uses an address at the monitored domain itself. You must operate inbound mail for that domain; the platform publishes no routing record for you.",
  },
};
export const statusCopy = {
  published: "Published",
  missing: "Missing",
  mismatch: "Does not match",
  unverifiable: "Could not be checked",
};
export const externalAuthorizationCopy = {
  "not-required": "Not required",
  published: "Published",
  missing: "Missing",
  mismatch: "Does not match",
  unverifiable: "Could not be checked",
};
export const verificationCopy = {
  verified: "Verified",
  incomplete: "Action needed",
  unverifiable: "Could not be checked",
};
export const domainHealthStateCopy = {
  healthy: "Healthy",
  stale: "Check is stale",
  "action-needed": "Records need action",
  "could-not-check": "Records could not be checked",
  unchecked: "Not yet checked",
};
export const healthCountCopy = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;
export const formatObservationTime = (value) => formatOperatorTimestamp(value);
export function domainHealthState(health) {
  if (health === null || health === undefined) return "unchecked";
  if (health.isStale) return "stale";
  if (health.status === "incomplete" || health.actionNeededCount > 0) return "action-needed";
  if (health.status === "unverifiable" || health.uncheckedCount > 0) return "could-not-check";
  return "healthy";
}
export function needsManualVerification(health) {
  return (
    health === null ||
    health === undefined ||
    health.status !== "verified" ||
    health.isStale ||
    health.actionNeededCount > 0 ||
    health.uncheckedCount > 0
  );
}
export function buildDomainMutationBody(
  currentDomain,
  requested,
  { preview = false, acknowledgeAddressChange = false } = {},
) {
  const body = {};
  if (requested.ingestMode !== currentDomain.ingestMode) body.ingestMode = requested.ingestMode;
  if (requested.isActive !== currentDomain.isActive) body.isActive = requested.isActive;
  if (requested.intentionallyNonSending !== currentDomain.intentionallyNonSending)
    body.intentionallyNonSending = requested.intentionallyNonSending;
  if (preview) body.preview = true;
  if (acknowledgeAddressChange) body.acknowledgeAddressChange = true;
  return body;
}
export function hasDomainChanges(currentDomain, requested) {
  return (
    requested.ingestMode !== currentDomain.ingestMode ||
    requested.isActive !== currentDomain.isActive ||
    requested.intentionallyNonSending !== currentDomain.intentionallyNonSending
  );
}
export function canApplyDomainChange(currentDomain, requested, preview, acknowledged) {
  return (
    hasDomainChanges(currentDomain, requested) &&
    preview != null &&
    (requested.ingestMode === currentDomain.ingestMode || acknowledged)
  );
}
export function copyValueForRecord(record, verification) {
  if (record.kind !== "dmarc-policy") return record.value;
  if (verification?.status === "missing") return record.value;
  return typeof verification?.suggestedValue === "string" ? verification.suggestedValue : null;
}
export function isMtastsPreview(preview) {
  return (
    preview !== null &&
    typeof preview === "object" &&
    typeof preview.mode === "string" &&
    Array.isArray(preview.mx) &&
    preview.mx.every((record) => typeof record === "string") &&
    typeof preview.dnsRecord === "string" &&
    typeof preview.body === "string"
  );
}

const mtastsModes = new Set(["none", "testing", "enforce"]);

export function isMtastsInitialState(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.domain !== "string" ||
    !["absent", "inactive", "prepared"].includes(value.state)
  )
    return false;
  if (value.state !== "prepared") return value.policy === undefined;
  const policy = value.policy;
  return (
    (value.discovery === "pending" || value.discovery === "published") &&
    policy !== null &&
    typeof policy === "object" &&
    !Array.isArray(policy) &&
    typeof policy.id === "string" &&
    /^[A-Za-z0-9]{1,32}$/u.test(policy.id) &&
    mtastsModes.has(policy.mode) &&
    Array.isArray(policy.mx) &&
    (policy.mode === "none" ? policy.mx.length === 0 : policy.mx.length > 0) &&
    policy.mx.every((record) => typeof record === "string") &&
    Number.isSafeInteger(policy.maxAge) &&
    policy.maxAge >= 0 &&
    typeof policy.body === "string" &&
    policy.body.length > 0 &&
    typeof policy.createdAt === "string" &&
    Number.isSafeInteger(policy.revision) &&
    policy.revision > 0 &&
    (policy.publishedAt === null || typeof policy.publishedAt === "string")
  );
}

function isProviderDnsRecordList(records) {
  return (
    Array.isArray(records) &&
    records.every(
      (record) =>
        record !== null &&
        typeof record === "object" &&
        !Array.isArray(record) &&
        typeof record.name === "string" &&
        record.type === "TXT" &&
        typeof record.value === "string",
    )
  );
}

function isProviderDnsZone(zone) {
  return (
    zone !== null &&
    typeof zone === "object" &&
    !Array.isArray(zone) &&
    typeof zone.id === "string" &&
    typeof zone.name === "string"
  );
}

export function isProviderDnsPublication(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (!isProviderDnsRecordList(value.records)) return false;
  if (value.status === "raw-records") return value.reason === "provider-unavailable";
  if (value.status === "zone-not-in-scope") return typeof value.domain === "string";
  if (value.status === "confirmed") {
    return isProviderDnsZone(value.zone) && isProviderDnsRecordList(value.published);
  }
  if (value.status === "unconfirmed") {
    return (
      isProviderDnsZone(value.zone) &&
      isProviderDnsRecordList(value.published) &&
      isProviderDnsRecordList(value.pending)
    );
  }
  return false;
}
