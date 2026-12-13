import type { DomainDnsSnapshotRecord } from "../../domains/snapshot";
import type { EvidenceAvailability } from "../reports/models";
import { parseDmarcRecord } from "../../assessment/checks/dmarc/record";

export type RecommendationEvidenceState = "available" | "skipped" | "unavailable";

export type RecommendationRiskLevel = "low" | "medium" | "high" | "critical";

export interface RecommendationRisk {
  readonly level: RecommendationRiskLevel;
  readonly detail: string;
}

export type CurrentRecommendationDnsRecord = Pick<
  DomainDnsSnapshotRecord,
  "recordKind" | "lookupName" | "recordType" | "state" | "value" | "preference"
>;

export interface RecommendationDnsSnapshot {
  readonly domain: string;
  readonly records: readonly CurrentRecommendationDnsRecord[];
}

export interface DmarcRecommendationEvidence {
  readonly state: RecommendationEvidenceState;
  readonly policy: "none" | "quarantine" | "reject" | null;
  readonly existingSubdomainPolicy: "none" | "quarantine" | "reject" | null;
  readonly nonExistentSubdomainPolicy: "none" | "quarantine" | "reject" | null;
  readonly detail: string;
}

export interface RecommendationSpfEvidence {
  readonly state: RecommendationEvidenceState;
  readonly recommendedRecord: string | null;
  readonly detail: string;
}

export interface DomainPolicyRecommendationInput {
  readonly policyDomain: string;
  readonly intentionallyNonSending: boolean | null;
  readonly observedMessageCount: number | null;
  /** Whether the parsed-row evidence behind observedMessageCount remains readable. */
  readonly evidenceAvailability?: EvidenceAvailability;
  readonly currentSnapshot: RecommendationDnsSnapshot | null;
  readonly dmarc: DmarcRecommendationEvidence;
  readonly spf: RecommendationSpfEvidence;
}

export interface RecommendedDnsRecord {
  readonly id: "dmarc" | "spf" | "mx-null";
  readonly name: string;
  readonly type: "TXT" | "MX";
  readonly current: {
    readonly state: "present" | "absent" | "unresolved";
    readonly values: readonly string[];
  };
  readonly recommendedValue: string | null;
  readonly reason: string;
  readonly risk: RecommendationRisk;
  readonly diff: {
    readonly action: "add" | "replace" | "keep" | "unavailable";
    readonly currentValues: readonly string[];
    readonly recommendedValue: string | null;
    readonly detail: string;
  };
}

export interface PolicyRecommendationGroup {
  readonly kind: "sending-record-set" | "non-sending-hardening" | "evidence-unavailable";
  readonly title: string;
  readonly reason: string;
  readonly risk: RecommendationRisk;
  readonly records: readonly RecommendedDnsRecord[];
}

export interface DomainPolicyRecommendation {
  readonly policyDomain: string;
  readonly evidenceAvailability: EvidenceAvailability;
  readonly complete: boolean;
  readonly group: PolicyRecommendationGroup;
}

export function buildDomainPolicyRecommendation(
  input: DomainPolicyRecommendationInput,
): DomainPolicyRecommendation {
  const policyDomain = requiredDomain(input.policyDomain);
  const evidenceAvailability =
    input.evidenceAvailability ??
    (input.observedMessageCount === null ? "never-received" : "available");
  if (
    input.currentSnapshot !== null &&
    requiredDomain(input.currentSnapshot.domain) !== policyDomain
  ) {
    throw new Error("Recommendation snapshot crossed its policy-domain boundary.");
  }
  if (input.intentionallyNonSending === true && input.observedMessageCount === 0) {
    const records = Object.freeze([
      recommendationRecord(input, {
        id: "mx-null",
        name: policyDomain,
        type: "MX",
        recommendedValue: "0 .",
        reason: "An exclusive null MX states that this domain accepts no inbound mail.",
        risk: {
          level: "high",
          detail:
            "Publishing null MX prevents normal inbound delivery; apply it only while the domain is intentionally non-receiving.",
        },
      }),
      recommendationRecord(input, {
        id: "spf",
        name: policyDomain,
        type: "TXT",
        recommendedValue: "v=spf1 -all",
        reason: "SPF -all authorises no sending source for an intentionally non-sending domain.",
        risk: {
          level: "critical",
          detail:
            "Any legitimate sender using this domain will fail SPF after this record is published.",
        },
      }),
      recommendationRecord(input, {
        id: "dmarc",
        name: `_dmarc.${policyDomain}`,
        type: "TXT",
        recommendedValue: "v=DMARC1; p=reject; sp=reject; np=reject",
        reason:
          "Reject policy for the domain, existing subdomains and non-existent subdomains closes every DMARC fallback for a no-mail domain.",
        risk: {
          level: "critical",
          detail:
            "Receivers can reject mail using this domain or its subdomains; investigate any legitimate traffic before publishing.",
        },
      }),
    ]);
    return Object.freeze({
      policyDomain,
      evidenceAvailability,
      complete: true,
      group: Object.freeze({
        kind: "non-sending-hardening" as const,
        title: "Non-sending domain hardening",
        reason:
          "This domain is explicitly marked non-sending and has no observed report volume, so its mail posture should be closed as one set.",
        risk: Object.freeze({
          level: "critical" as const,
          detail:
            "The set deliberately prevents sending and receiving; a mistaken non-sending classification can interrupt legitimate mail.",
        }),
        records,
      }),
    });
  }
  if (input.intentionallyNonSending === false) {
    const dmarcValue = sendingDmarcValue(input, policyDomain);
    const spfValue = sendingSpfValue(input);
    const dmarcRisk = dmarcRecommendationRisk(input.dmarc);
    const spfRisk = Object.freeze({
      level: "high" as const,
      detail:
        "An incorrect SPF record can cause legitimate mail to fail authentication; publish only the exact mechanisms established by stored evidence.",
    });
    const records = Object.freeze([
      recommendationRecord(input, {
        id: "dmarc",
        name: `_dmarc.${policyDomain}`,
        type: "TXT",
        recommendedValue: dmarcValue,
        reason: input.dmarc.detail,
        risk: dmarcRisk,
      }),
      recommendationRecord(input, {
        id: "spf",
        name: policyDomain,
        type: "TXT",
        recommendedValue: spfValue,
        reason: input.spf.detail,
        risk: spfRisk,
      }),
    ]);
    const complete = dmarcValue !== null && spfValue !== null;
    return Object.freeze({
      policyDomain,
      evidenceAvailability,
      complete,
      group: Object.freeze({
        kind: complete ? ("sending-record-set" as const) : ("evidence-unavailable" as const),
        title: complete
          ? "Sending-domain policy record set"
          : "Policy recommendation evidence unavailable",
        reason: complete
          ? "The recommended DMARC and SPF values come from the supplied assessment and stored source evidence."
          : "At least one exact value is unavailable, so the engine preserves that gap instead of inventing a publishable record.",
        risk: Object.freeze(maxRisk(dmarcRisk, spfRisk)),
        records,
      }),
    });
  }
  const postureConflict =
    input.intentionallyNonSending === true &&
    input.observedMessageCount !== null &&
    input.observedMessageCount > 0;
  const unavailableRisk = Object.freeze({
    level: postureConflict ? ("critical" as const) : ("high" as const),
    detail: postureConflict
      ? "Observed mail contradicts the non-sending designation; publishing a no-mail hardening set could interrupt real traffic."
      : "The domain sending posture is not established, so choosing either a sending policy or a no-mail hardening set could be wrong.",
  });
  const records = Object.freeze([
    recommendationRecord(input, {
      id: "dmarc",
      name: `_dmarc.${policyDomain}`,
      type: "TXT",
      recommendedValue: null,
      reason: input.dmarc.detail,
      risk: unavailableRisk,
    }),
    recommendationRecord(input, {
      id: "spf",
      name: policyDomain,
      type: "TXT",
      recommendedValue: null,
      reason: input.spf.detail,
      risk: unavailableRisk,
    }),
  ]);
  return Object.freeze({
    policyDomain,
    evidenceAvailability,
    complete: false,
    group: Object.freeze({
      kind: "evidence-unavailable" as const,
      title: postureConflict
        ? "Non-sending posture conflicts with observed mail"
        : "Sending posture evidence unavailable",
      reason: postureConflict
        ? "Investigate the observed traffic before generating any publishable mail policy record set."
        : "The engine cannot select a sending-domain record set or no-mail hardening set until the domain posture is known.",
      risk: unavailableRisk,
      records,
    }),
  });
}

interface RecordRecommendationInput {
  readonly id: RecommendedDnsRecord["id"];
  readonly name: string;
  readonly type: RecommendedDnsRecord["type"];
  readonly recommendedValue: string | null;
  readonly reason: string;
  readonly risk: RecommendationRisk;
}

function recommendationRecord(
  input: DomainPolicyRecommendationInput,
  recommendation: RecordRecommendationInput,
): RecommendedDnsRecord {
  const current = currentRecord(
    input.currentSnapshot,
    recommendation.id,
    recommendation.name,
    recommendation.type,
  );
  const action =
    recommendation.recommendedValue === null || current.state === "unresolved"
      ? ("unavailable" as const)
      : current.state === "absent"
        ? ("add" as const)
        : current.values.length === 1 && current.values[0] === recommendation.recommendedValue
          ? ("keep" as const)
          : ("replace" as const);
  return Object.freeze({
    ...recommendation,
    risk: Object.freeze(recommendation.risk),
    current,
    diff: Object.freeze({
      action,
      currentValues: current.values,
      recommendedValue: recommendation.recommendedValue,
      detail:
        action === "unavailable"
          ? recommendation.recommendedValue === null
            ? "No exact recommended value is available from the supplied evidence."
            : "The current DNS value is unresolved, so the exact change cannot be diffed safely."
          : action === "add"
            ? `Add ${recommendation.type} ${recommendation.name} with the recommended value.`
            : action === "keep"
              ? "The current DNS value already matches the recommendation exactly."
              : `Replace the current ${recommendation.type} value set with the recommended value after reviewing the stated risk.`,
    }),
  });
}

function sendingDmarcValue(
  input: DomainPolicyRecommendationInput,
  policyDomain: string,
): string | null {
  const evidence = input.dmarc;
  if (
    evidence.state !== "available" ||
    evidence.policy === null ||
    evidence.existingSubdomainPolicy === null ||
    evidence.nonExistentSubdomainPolicy === null
  ) {
    return null;
  }
  const current = currentRecord(input.currentSnapshot, "dmarc", `_dmarc.${policyDomain}`, "TXT");
  if (current.state === "unresolved") return null;
  if (current.state === "present") {
    if (current.values.length !== 1) return null;
    const parsed = parseDmarcRecord(current.values[0] ?? "");
    if (!parsed.valid) return null;
    return mergeDmarcRecord(parsed.orderedTags, evidence);
  }
  return `v=DMARC1; p=${evidence.policy}; sp=${evidence.existingSubdomainPolicy}; np=${evidence.nonExistentSubdomainPolicy}`;
}

function mergeDmarcRecord(
  current: readonly {
    readonly name: string;
    readonly value: string;
    readonly raw?: string;
  }[],
  evidence: DmarcRecommendationEvidence,
): string {
  const preserved = current.filter(
    ({ name }) => !["v", "p", "sp", "np", "pct", "t", "rf", "ri"].includes(name),
  );
  return [
    "v=DMARC1",
    `p=${evidence.policy ?? "none"}`,
    `sp=${evidence.existingSubdomainPolicy ?? "none"}`,
    `np=${evidence.nonExistentSubdomainPolicy ?? "none"}`,
    "t=n",
    ...preserved.map(({ name, value, raw }) => raw ?? `${name}=${value}`),
  ].join("; ");
}

function sendingSpfValue(input: DomainPolicyRecommendationInput): string | null {
  if (input.spf.state !== "available" || input.spf.recommendedRecord === null) {
    return null;
  }
  const value = input.spf.recommendedRecord.trim();
  return /^v=spf1(?:\s|$)/iu.test(value) ? value : null;
}

function dmarcRecommendationRisk(evidence: DmarcRecommendationEvidence): RecommendationRisk {
  const level =
    evidence.policy === "reject" || evidence.existingSubdomainPolicy === "reject"
      ? ("critical" as const)
      : evidence.policy === "quarantine" || evidence.existingSubdomainPolicy === "quarantine"
        ? ("high" as const)
        : ("medium" as const);
  return Object.freeze({
    level,
    detail:
      "DMARC enforcement can quarantine or reject legitimate mail that is not represented correctly in the evidence; review the stated domain and subdomain policies before publishing.",
  });
}

function maxRisk(left: RecommendationRisk, right: RecommendationRisk): RecommendationRisk {
  const order: Readonly<Record<RecommendationRiskLevel, number>> = {
    low: 0,
    medium: 1,
    high: 2,
    critical: 3,
  };
  return order[left.level] >= order[right.level] ? left : right;
}

function currentRecord(
  snapshot: RecommendationDnsSnapshot | null,
  id: RecommendedDnsRecord["id"],
  name: string,
  type: RecommendedDnsRecord["type"],
): RecommendedDnsRecord["current"] {
  if (snapshot === null) return unresolvedCurrent();
  const recordKind = id === "mx-null" ? "mx" : id;
  const rows = snapshot.records.filter(
    (record) =>
      record.recordKind === recordKind && record.lookupName === name && record.recordType === type,
  );
  if (rows.length === 0 || rows.some((record) => record.state === "unresolved"))
    return unresolvedCurrent();
  const values = Object.freeze(
    rows
      .filter(
        (record): record is typeof record & { readonly value: string } =>
          record.state === "present" && record.value !== null,
      )
      .map((record) =>
        type === "MX" && record.preference !== null
          ? `${String(record.preference)} ${record.value}`
          : record.value,
      ),
  );
  return Object.freeze({
    state: values.length > 0 ? ("present" as const) : ("absent" as const),
    values,
  });
}

function unresolvedCurrent(): RecommendedDnsRecord["current"] {
  return Object.freeze({
    state: "unresolved" as const,
    values: Object.freeze([]),
  });
}

function requiredDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    domain === "" ||
    domain.length > 253 ||
    !domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    throw new Error("Policy recommendation domain is invalid.");
  }
  return domain;
}
