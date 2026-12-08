import {
  createCentralReportAddress,
  createExternalAuthorizationRecord,
  type IngestMode,
} from "../ingest/addressing";
import { parseDmarcRecord } from "../assessment/checks/dmarc/record";

export type RecordKind = "dmarc-policy" | "external-authorization";
export type RecordStatus = "published" | "missing" | "mismatch" | "unverifiable";
export type VerificationStatus = "verified" | "incomplete" | "unverifiable";
export type PublishedBy = "customer" | "platform";

export interface RequiredDnsRecord {
  readonly kind: RecordKind;
  readonly name: string;
  readonly type: "TXT";
  readonly value: string;
  readonly publishedBy: PublishedBy;
  readonly rationale: string;
}

export interface RecordVerification {
  readonly kind: RecordKind;
  readonly name: string;
  readonly expected: string;
  readonly observed: readonly string[];
  readonly status: RecordStatus;
  readonly detail: string | null;
  /**
   * The merged record to publish in place of `expected`, when an existing
   * record already holds tags worth preserving. Non-null only for a
   * `dmarc-policy` record whose status is `mismatch`; null in every other
   * case, including every `external-authorization` record.
   */
  readonly suggestedValue: string | null;
}

export interface DomainVerification {
  readonly status: VerificationStatus;
  readonly checkedAt: string;
  readonly records: readonly RecordVerification[];
  readonly missingRecords: readonly RequiredDnsRecord[];
}

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/** Normalises a user-supplied domain, or returns null when it is not usable. */
export function normalizeMonitoredDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return DOMAIN_PATTERN.test(normalized) ? normalized : null;
}

/**
 * An external reporting authorization record is required unless the reporting
 * domain sits at or beneath the monitored domain. Comparing labels rather than
 * organisational domains can only require a redundant record, never omit a
 * required one.
 */
export function requiresExternalAuthorization(
  monitoredDomain: string,
  reportingDomain: string,
): boolean {
  return !(reportingDomain === monitoredDomain || reportingDomain.endsWith(`.${monitoredDomain}`));
}

export function reportAddressFor(
  monitoredDomain: string,
  ingestMode: IngestMode,
  reportToken: string,
  reportingDomain: string,
): string {
  return ingestMode === "central"
    ? createCentralReportAddress(reportToken, reportingDomain)
    : `dmarc@${monitoredDomain}`;
}

/** The complete, exact set of DNS records a monitored domain needs. */
export function requiredRecordsFor(
  monitoredDomain: string,
  ingestMode: IngestMode,
  reportToken: string,
  reportingDomain: string,
): readonly RequiredDnsRecord[] {
  const reportAddress = reportAddressFor(monitoredDomain, ingestMode, reportToken, reportingDomain);
  const records: RequiredDnsRecord[] = [
    {
      kind: "dmarc-policy",
      name: `_dmarc.${monitoredDomain}`,
      type: "TXT",
      value: `v=DMARC1; p=none; rua=mailto:${reportAddress}`,
      publishedBy: "customer",
      rationale:
        "Publishes the DMARC policy and tells receivers where to send aggregate reports. p=none observes without affecting delivery.",
    },
  ];

  if (ingestMode === "central" && requiresExternalAuthorization(monitoredDomain, reportingDomain)) {
    const authorization = createExternalAuthorizationRecord(monitoredDomain, reportingDomain);
    records.push({
      kind: "external-authorization",
      name: authorization.name,
      type: "TXT",
      value: authorization.value,
      publishedBy: "platform",
      rationale:
        "Authorises this reporting destination to receive reports for a domain outside its own namespace, as RFC 9990 section 4 requires. It is published in the reporting infrastructure zone, not yours.",
    });
  }

  return Object.freeze(records);
}

export interface ObservedRecords {
  readonly name: string;
  readonly records: readonly string[];
  /** True when the lookup itself could not produce a definitive answer. */
  readonly unresolved: boolean;
}

export function verifyRecord(
  required: RequiredDnsRecord,
  observed: ObservedRecords,
): RecordVerification {
  const base = {
    kind: required.kind,
    name: required.name,
    expected: required.value,
    observed: Object.freeze([...observed.records]),
  };

  if (observed.unresolved) {
    return Object.freeze({
      ...base,
      status: "unverifiable" as const,
      detail:
        "The DNS lookup did not complete, so this record is neither confirmed present nor confirmed absent.",
      suggestedValue: null,
    });
  }

  const candidates = observed.records.filter((record) =>
    /^\s*[vV]\s*=\s*DMARC1\s*(?:;|$)/u.test(record),
  );

  if (candidates.length === 0) {
    return Object.freeze({
      ...base,
      status: observed.records.length === 0 ? ("missing" as const) : ("mismatch" as const),
      detail:
        observed.records.length === 0
          ? `No TXT record exists at ${required.name}.`
          : required.kind === "external-authorization"
            ? `A TXT record exists at ${required.name}, but its value does not authorise this reporting destination.`
            : `A TXT record exists at ${required.name} but none of them start with v=DMARC1.`,
      suggestedValue: null,
    });
  }

  if (required.kind === "external-authorization") {
    return Object.freeze({
      ...base,
      status: "published" as const,
      detail: null,
      suggestedValue: null,
    });
  }

  const expectedRua = extractRua(required.value);
  const matched = candidates.find((candidate) =>
    extractRua(candidate).some((uri) => expectedRua.includes(uri)),
  );

  if (matched === undefined) {
    const firstCandidate = candidates[0];
    const parsedCandidate =
      candidates.length === 1 && firstCandidate !== undefined
        ? parseDmarcRecord(firstCandidate)
        : null;
    return Object.freeze({
      ...base,
      status: "mismatch" as const,
      detail:
        candidates.length > 1
          ? `More than one DMARC record is published at ${required.name}. RFC 9989 section 4.10 requires receivers to discard all of them, so this domain currently has no DMARC policy in effect and no reports are being sent anywhere. Consolidate them into a single record before adding this address.`
          : parsedCandidate?.valid === false
            ? `The DMARC record at ${required.name} is invalid and cannot be merged safely. Correct it to one valid RFC 9989 record, then add ${expectedRua[0] ?? "the expected address"} to its rua list.`
            : `A DMARC record exists at ${required.name} but its rua does not include ${expectedRua[0] ?? "the expected address"}. Add that address to the existing rua rather than replacing the record.`,
      // Merging into one of several records would produce a record the
      // operator publishes while the conflicting one remains, leaving the
      // domain with no policy at all. Consolidation has to come first.
      suggestedValue:
        candidates.length !== 1 || firstCandidate === undefined || parsedCandidate?.valid !== true
          ? null
          : mergeDmarcRecord(required.value, firstCandidate),
    });
  }

  return Object.freeze({
    ...base,
    status: "published" as const,
    detail: null,
    suggestedValue: null,
  });
}

/**
 * Merges this platform's requirements into an existing DMARC record rather
 * than replacing it. Every tag the platform does not own is preserved
 * verbatim, in its original order, with `v=DMARC1` kept first. The
 * platform's report address is appended to the existing `rua` list (RFC
 * 9989 section 4.8 defines `rua` as comma-separated). The policy is never
 * weakened: an existing `p` tag is retained exactly as published, and
 * `p=none` is only ever supplied when the observed record has no `p` tag
 * at all.
 */
function mergeDmarcRecord(requiredValue: string, observedRaw: string): string {
  // extractRua already returns the full scheme-qualified URI (e.g.
  // "mailto:token@reporting.invalid"), not a bare address.
  const ourUri = extractRua(requiredValue)[0] ?? "";

  const observed = parseDmarcRecord(observedRaw);
  const withoutV = observed.orderedTags.filter((tag) => tag.name !== "v");
  const entries = withoutV.map((tag) => ({ ...tag, changed: false }));

  if (!entries.some((tag) => tag.name === "p")) {
    entries.push({ name: "p", value: "none", changed: true });
  }

  const alreadyPresent = (observed.tags.rua ?? []).some(
    (uri) => uri.uri.toLowerCase() === ourUri.toLowerCase(),
  );
  const ruaIndex = entries.findIndex((tag) => tag.name === "rua");
  if (ruaIndex === -1) {
    entries.push({ name: "rua", value: ourUri, changed: true });
  } else if (!alreadyPresent) {
    const existing = entries[ruaIndex];
    if (existing !== undefined) {
      entries[ruaIndex] = {
        name: "rua",
        value: `${existing.value},${ourUri}`,
        changed: true,
      };
    }
  }

  return [
    "v=DMARC1",
    ...entries.map((tag) =>
      tag.changed ? `${tag.name}=${tag.value}` : (tag.raw ?? `${tag.name}=${tag.value}`),
    ),
  ].join("; ");
}

export function summarizeVerification(
  required: readonly RequiredDnsRecord[],
  results: readonly RecordVerification[],
  checkedAt: string,
): DomainVerification {
  const status: VerificationStatus = results.every((result) => result.status === "published")
    ? "verified"
    : results.some((result) => result.status === "missing" || result.status === "mismatch")
      ? "incomplete"
      : "unverifiable";

  // A record that could not be checked is not reported as absent. Unknown is
  // neither a pass nor a failure, exactly as a skipped assessment check is.
  const actionable = new Map(
    results
      .filter((result) => result.status === "missing" || result.status === "mismatch")
      .map((result) => [result.name, result.suggestedValue] as const),
  );

  return Object.freeze({
    status,
    checkedAt,
    records: Object.freeze([...results]),
    missingRecords: Object.freeze(
      required
        .filter((record) => actionable.has(record.name))
        .map((record) => {
          const suggestedValue = actionable.get(record.name) ?? null;
          return suggestedValue === null
            ? record
            : Object.freeze({ ...record, value: suggestedValue });
        }),
    ),
  });
}

function extractRua(record: string): string[] {
  const uris: string[] = [];
  for (const tag of record.split(";")) {
    const [name, ...rest] = tag.split("=");
    if (name?.trim().toLowerCase() !== "rua") continue;
    for (const uri of rest.join("=").split(",")) {
      // RFC 9989 section 4.8 marks the "!size" suffix obsolete but directs
      // reporters to ignore it where present, so it is stripped before
      // comparison rather than treated as part of the address.
      const normalized = uri.trim().toLowerCase().split("!", 1)[0]?.trim() ?? "";
      if (normalized !== "") uris.push(normalized);
    }
  }
  return uris;
}
