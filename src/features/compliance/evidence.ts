import type { FindingStatus, RunOutcome } from "../../shared/types";

export interface ComplianceEvidenceFinding {
  readonly checkId: string;
  readonly status: FindingStatus;
  readonly severity: "critical" | "warn" | "info";
  readonly observed: string | null;
  readonly expected: string | null;
  readonly detail: string | null;
}

export interface ComplianceEvidenceAssessment {
  readonly runId: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly score: number | null;
  readonly grade: string | null;
  readonly outcome: RunOutcome | "unknown";
  readonly findings: readonly ComplianceEvidenceFinding[];
}

export interface ComplianceEvidenceSnapshot {
  readonly domains: readonly {
    readonly policyDomain: string;
    readonly assessment: ComplianceEvidenceAssessment | null;
    readonly latestAttemptFailedAt?: string;
  }[];
}

export interface ComplianceEvidenceSource {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly checkedAt: "2026-08-24";
}

export interface ComplianceEvidenceDomainMapping {
  readonly policyDomain: string;
  readonly assessmentRunId: number | null;
  readonly assessedAt: string | null;
  readonly latestAttemptFailedAt?: string;
  readonly evidenceStatus: FindingStatus;
  readonly findings: readonly ComplianceEvidenceFinding[];
}

export interface ComplianceEvidenceMapping {
  readonly id: string;
  readonly framework: string;
  readonly requirement: string;
  readonly basis: "mandated" | "supported";
  readonly applicability: "not-assessable";
  readonly statement: string;
  readonly sourceId: string;
  readonly evidenceStatus: FindingStatus;
  readonly domains: readonly ComplianceEvidenceDomainMapping[];
}

export interface ComplianceEvidencePack {
  readonly schemaVersion: "compliance-evidence.v1";
  readonly chosenAt: string;
  readonly generatedAt: string;
  readonly sources: readonly ComplianceEvidenceSource[];
  readonly mappings: readonly ComplianceEvidenceMapping[];
  readonly summary: {
    readonly domains: number;
    readonly mappings: number;
    readonly mappingsWithPassingEvidence: number;
    readonly mappingsWithSkippedEvidence: number;
  };
}

const VERIFIED_AT = "2026-08-24" as const;

export const COMPLIANCE_EVIDENCE_SOURCES: readonly ComplianceEvidenceSource[] = Object.freeze([
  {
    id: "pci-dss-v4.0.1",
    title: "Payment Card Industry Data Security Standard v4.0.1",
    url: "https://www.pcisecuritystandards.org/document_library/?category=pcidss&document=pci_dss",
    checkedAt: VERIFIED_AT,
  },
  {
    id: "google-email-sender-guidelines",
    title: "Email sender guidelines",
    url: "https://support.google.com/a/answer/81126?hl=en",
    checkedAt: VERIFIED_AT,
  },
  {
    id: "yahoo-sender-requirements",
    title: "Sender Requirements & Recommendations",
    url: "https://senders.yahooinc.com/best-practices/",
    checkedAt: VERIFIED_AT,
  },
  {
    id: "microsoft-high-volume-sender-requirements",
    title: "Strengthening email ecosystem: Outlook's new requirements for high-volume senders",
    url: "https://techcommunity.microsoft.com/blog/microsoftdefenderforoffice365blog/strengthening-email-ecosystem-outlook%E2%80%99s-new-requirements-for-high%E2%80%90volume-senders/4399730",
    checkedAt: VERIFIED_AT,
  },
  {
    id: "nis2",
    title: "Directive (EU) 2022/2555 (NIS2)",
    url: "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32022L2555",
    checkedAt: VERIFIED_AT,
  },
  {
    id: "dora",
    title: "Regulation (EU) 2022/2554 (DORA)",
    url: "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32022R2554",
    checkedAt: VERIFIED_AT,
  },
]);

const authenticationCheckIds = Object.freeze([
  "spf-record",
  "dkim-observed-selector-records",
  "dmarc-policy",
  "hygiene-bulk-sender",
]);

interface MappingDefinition {
  readonly id: string;
  readonly framework: string;
  readonly requirement: string;
  readonly basis: "mandated" | "supported";
  readonly statement: string;
  readonly sourceId: string;
  readonly checkIds: readonly string[];
}

const mappingDefinitions: readonly MappingDefinition[] = Object.freeze([
  {
    id: "pci-dss-5.4.1",
    framework: "PCI DSS v4.0.1",
    requirement: "5.4.1",
    basis: "supported",
    statement:
      "Requirement 5.4.1 mandates processes and automated mechanisms that detect and protect personnel against phishing attacks. It does not mandate SPF, DKIM, or DMARC; this pack supplies email-authentication posture only as supporting evidence.",
    sourceId: "pci-dss-v4.0.1",
    checkIds: authenticationCheckIds,
  },
  {
    id: "google-bulk-sender-auth",
    framework: "Google email sender guidelines",
    requirement: "Requirements for sending 5,000 or more messages per day to Gmail accounts",
    basis: "mandated",
    statement:
      "The published bulk-sender requirements mandate SPF, DKIM, DMARC and From-domain alignment. Receiver-scoped daily volume and message-level alignment are not established by this estate snapshot, so applicability remains not assessable.",
    sourceId: "google-email-sender-guidelines",
    checkIds: authenticationCheckIds,
  },
  {
    id: "yahoo-bulk-sender-auth",
    framework: "Yahoo Sender Requirements & Recommendations",
    requirement: "Requirements for Bulk Senders — Authenticate your mail",
    basis: "mandated",
    statement:
      "The published bulk-sender requirements mandate SPF, DKIM, a valid DMARC policy of at least p=none that passes, and From-domain alignment. Bulk-sender classification and message-level alignment are not established by this estate snapshot.",
    sourceId: "yahoo-sender-requirements",
    checkIds: authenticationCheckIds,
  },
  {
    id: "microsoft-bulk-sender-auth",
    framework: "Outlook high-volume sender requirements",
    requirement: "Authentication requirements for domains sending over 5,000 emails per day",
    basis: "mandated",
    statement:
      "The published high-volume sender requirements mandate SPF, DKIM and DMARC for mail to Outlook consumer domains. Receiver-scoped daily volume and message-level authentication are not established by this estate snapshot.",
    sourceId: "microsoft-high-volume-sender-requirements",
    checkIds: authenticationCheckIds,
  },
  {
    id: "nis2-21.2.g",
    framework: "NIS2",
    requirement: "Article 21(2)(g)",
    basis: "supported",
    statement:
      "Article 21(2)(g) requires basic cyber-hygiene practices and cybersecurity training. It does not name SPF, DKIM or DMARC; email-authentication posture is supporting evidence only.",
    sourceId: "nis2",
    checkIds: authenticationCheckIds,
  },
  {
    id: "dora-9",
    framework: "DORA",
    requirement: "Article 9 — Protection and prevention",
    basis: "supported",
    statement:
      "Article 9 requires ICT protection and prevention measures. It does not name SPF, DKIM or DMARC; email-authentication posture is supporting evidence only.",
    sourceId: "dora",
    checkIds: authenticationCheckIds,
  },
]);

export function buildComplianceEvidencePack(
  snapshot: ComplianceEvidenceSnapshot,
  chosenAt: Date,
): ComplianceEvidencePack {
  if (Number.isNaN(chosenAt.valueOf())) throw new Error("Compliance evidence point is invalid.");
  const timestamp = chosenAt.toISOString();
  const mappings = mappingDefinitions.map((definition) =>
    mappingFromDefinition(definition, snapshot),
  );

  return {
    schemaVersion: "compliance-evidence.v1",
    chosenAt: timestamp,
    generatedAt: timestamp,
    sources: COMPLIANCE_EVIDENCE_SOURCES,
    mappings,
    summary: {
      domains: snapshot.domains.length,
      mappings: mappings.length,
      mappingsWithPassingEvidence: mappings.filter((mapping) => mapping.evidenceStatus === "pass")
        .length,
      mappingsWithSkippedEvidence: mappings.filter(
        (mapping) => mapping.evidenceStatus === "skipped",
      ).length,
    },
  };
}

function mappingFromDefinition(
  definition: MappingDefinition,
  snapshot: ComplianceEvidenceSnapshot,
): ComplianceEvidenceMapping {
  const domains = snapshot.domains.map((domain) => domainMapping(domain, definition.checkIds));
  return {
    id: definition.id,
    framework: definition.framework,
    requirement: definition.requirement,
    basis: definition.basis,
    applicability: "not-assessable",
    statement: definition.statement,
    sourceId: definition.sourceId,
    evidenceStatus: aggregateStatuses(domains.map((domain) => domain.evidenceStatus)),
    domains,
  };
}

const ADVISORY_ONLY_SKIP_CHECK_IDS = new Set(["hygiene-bulk-sender"]);

function domainMapping(
  domain: ComplianceEvidenceSnapshot["domains"][number],
  checkIds: readonly string[],
): ComplianceEvidenceDomainMapping {
  const available = new Map(
    (domain.assessment?.findings ?? []).map((finding) => [finding.checkId, finding]),
  );
  const findings = checkIds.map(
    (checkId) =>
      available.get(checkId) ?? {
        checkId,
        status: "skipped" as const,
        severity: "info" as const,
        observed: null,
        expected: null,
        detail:
          domain.assessment === null
            ? "Skipped because no scored assessment existed at the chosen point in time."
            : "Skipped because this check was not present in the selected assessment.",
      },
  );
  const scoringStatuses = findings
    .filter(
      (finding) =>
        !(finding.status === "skipped" && ADVISORY_ONLY_SKIP_CHECK_IDS.has(finding.checkId)),
    )
    .map((finding) => finding.status);
  return {
    policyDomain: domain.policyDomain,
    assessmentRunId: domain.assessment?.runId ?? null,
    assessedAt: domain.assessment?.finishedAt ?? null,
    ...(domain.latestAttemptFailedAt === undefined
      ? {}
      : { latestAttemptFailedAt: domain.latestAttemptFailedAt }),
    evidenceStatus: aggregateStatuses(
      scoringStatuses.length > 0 ? scoringStatuses : findings.map((finding) => finding.status),
    ),
    findings,
  };
}

function aggregateStatuses(statuses: readonly FindingStatus[]): FindingStatus {
  if (statuses.length === 0) return "skipped";
  if (statuses.includes("fail")) return "fail";
  if (statuses.includes("error")) return "error";
  if (statuses.includes("skipped")) return "skipped";
  if (statuses.includes("warn")) return "warn";
  if (statuses.includes("info")) return "info";
  return "pass";
}
