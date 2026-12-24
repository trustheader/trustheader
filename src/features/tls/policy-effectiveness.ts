import { saturatingAdd } from "./bounded-counts";

export type MtaStsMode = "none" | "testing" | "enforce";
export type PolicyEvidenceAvailability = "available" | "ambiguous" | "not-served" | "no-reports";
export type PolicyAttribution = "available" | "ambiguous" | "not-served";
export type TlsFailureCategory =
  "mta-sts-policy" | "delivery-path" | "unrelated-policy" | "unknown";

export interface ServedMtaStsPolicyVersion {
  readonly policyId: string;
  readonly mode: MtaStsMode;
  readonly mxPatterns: readonly string[];
  readonly maxAge: number;
  readonly publishedAt: string;
}

export interface TlsPolicyFailureObservation {
  readonly resultType: string;
  readonly failedSessions: number;
}

export interface TlsPolicyReportObservation {
  readonly reportId: number;
  readonly policyRowId: number;
  readonly reporter: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly policyType: string;
  readonly successfulSessions: number;
  readonly failedSessions: number;
  readonly failureDetails: readonly TlsPolicyFailureObservation[];
}

export interface CorrelatedPolicyCandidate {
  readonly policyId: string;
  readonly mode: MtaStsMode;
}

export interface CorrelatedTlsPolicyPeriod
  extends Omit<TlsPolicyReportObservation, "policyRowId" | "failureDetails"> {
  readonly attribution: PolicyAttribution;
  readonly candidatePolicies: readonly CorrelatedPolicyCandidate[];
}

export interface ClassifiedTlsPolicyFailure extends TlsPolicyFailureObservation {
  readonly category: TlsFailureCategory;
}

export interface TlsPolicyFailureSummary {
  readonly policyAttributable: number;
  readonly deliveryPath: number;
  readonly unrelatedPolicy: number;
  readonly unknown: number;
}

export type TestingToEnforceState =
  "ready-to-enforce" | "not-ready" | "cannot-evaluate" | "already-enforced";

export interface TestingToEnforceEvidence {
  readonly state: TestingToEnforceState;
  readonly policyId: string | null;
  readonly reasons: readonly string[];
}

export interface TlsPolicyEffectiveness {
  readonly policyDomain: string;
  readonly evidenceAvailability: PolicyEvidenceAvailability;
  readonly servedPolicies: readonly ServedMtaStsPolicyVersion[];
  readonly periods: readonly CorrelatedTlsPolicyPeriod[];
  readonly failures: readonly ClassifiedTlsPolicyFailure[];
  readonly failureSummary: TlsPolicyFailureSummary;
  readonly testingToEnforce: TestingToEnforceEvidence;
  readonly truncated?: boolean;
}

export interface TlsPolicyEffectivenessRepository {
  get(tenantId: string, policyDomain: string): Promise<TlsPolicyEffectiveness>;
}

const mtaStsPolicyFailures = new Set([
  "sts-policy-fetch-error",
  "sts-policy-invalid",
  "sts-webpki-invalid",
]);
const deliveryPathFailures = new Set([
  "starttls-not-supported",
  "certificate-host-mismatch",
  "certificate-expired",
  "certificate-not-trusted",
  "certificate-not-yet-valid",
  "validation-failure",
]);
const unrelatedPolicyFailures = new Set(["tlsa-invalid", "dnssec-invalid", "dane-required"]);

const MAX_MTA_STS_MAX_AGE_SECONDS = 31_557_600;

export interface CorrelateTlsPolicyEffectivenessOptions {
  readonly truncated?: boolean;
  readonly policyHistoryTruncated?: boolean;
}

export function correlateTlsPolicyEffectiveness(
  policyDomain: string,
  servedPolicies: readonly ServedMtaStsPolicyVersion[],
  observations: readonly TlsPolicyReportObservation[],
  options: CorrelateTlsPolicyEffectivenessOptions = {},
): TlsPolicyEffectiveness {
  const truncated = options.truncated === true || options.policyHistoryTruncated === true;
  const policyHistoryTruncated = options.policyHistoryTruncated === true;
  const versions = [...servedPolicies].sort(
    (left, right) => Date.parse(left.publishedAt) - Date.parse(right.publishedAt),
  );
  const periods = observations.map((observation) =>
    correlatePeriod(observation, versions, policyHistoryTruncated),
  );
  const failures = classifyFailures(observations);
  const failureSummary = summarizeFailures(failures);
  const evidenceAvailability = availability(periods);

  return {
    policyDomain,
    evidenceAvailability,
    servedPolicies: versions,
    periods,
    failures,
    failureSummary,
    testingToEnforce: enforceEvidence(
      versions,
      observations,
      periods,
      evidenceAvailability,
      truncated,
    ),
    truncated,
  };
}

function correlatePeriod(
  observation: TlsPolicyReportObservation,
  versions: readonly ServedMtaStsPolicyVersion[],
  policyHistoryTruncated: boolean,
): CorrelatedTlsPolicyPeriod {
  const candidates =
    observation.policyType === "sts"
      ? versions.filter((version, index) =>
          overlapsPossibleCacheWindow(observation, version, versions[index + 1]),
        )
      : [];
  const earliestRetainedPublishedAt =
    versions[0] === undefined ? undefined : Date.parse(versions[0].publishedAt) / 1_000;
  const overlapsTruncatedHistory =
    policyHistoryTruncated &&
    observation.policyType === "sts" &&
    earliestRetainedPublishedAt !== undefined &&
    observation.periodStart <= earliestRetainedPublishedAt + MAX_MTA_STS_MAX_AGE_SECONDS;
  const attribution: PolicyAttribution = overlapsTruncatedHistory
    ? "ambiguous"
    : candidates.length === 0
      ? "not-served"
      : candidates.length === 1
        ? "available"
        : "ambiguous";
  return {
    reportId: observation.reportId,
    reporter: observation.reporter,
    periodStart: observation.periodStart,
    periodEnd: observation.periodEnd,
    policyType: observation.policyType,
    successfulSessions: observation.successfulSessions,
    failedSessions: observation.failedSessions,
    attribution,
    candidatePolicies: candidates.map(({ policyId, mode }) => ({ policyId, mode })),
  };
}

function overlapsPossibleCacheWindow(
  observation: TlsPolicyReportObservation,
  version: ServedMtaStsPolicyVersion,
  nextVersion: ServedMtaStsPolicyVersion | undefined,
): boolean {
  const publishedAt = Date.parse(version.publishedAt) / 1_000;
  const possibleCacheEnd =
    nextVersion === undefined
      ? Number.POSITIVE_INFINITY
      : Date.parse(nextVersion.publishedAt) / 1_000 + version.maxAge;
  return observation.periodEnd >= publishedAt && observation.periodStart <= possibleCacheEnd;
}

function classifyFailures(
  observations: readonly TlsPolicyReportObservation[],
): readonly ClassifiedTlsPolicyFailure[] {
  const totals = new Map<string, ClassifiedTlsPolicyFailure>();
  for (const observation of observations) {
    let detailedSessions = 0;
    for (const failure of observation.failureDetails) {
      detailedSessions = saturatingAdd(detailedSessions, failure.failedSessions).value;
      const category = failureCategory(failure.resultType);
      const key = `${category}\u0000${failure.resultType}`;
      const current = totals.get(key);
      totals.set(key, {
        resultType: failure.resultType,
        failedSessions: saturatingAdd(current?.failedSessions ?? 0, failure.failedSessions).value,
        category,
      });
    }
    const unexplained = observation.failedSessions - detailedSessions;
    if (unexplained > 0) {
      const key = "unknown\u0000unclassified-failure-detail";
      const current = totals.get(key);
      totals.set(key, {
        resultType: "unclassified-failure-detail",
        failedSessions: saturatingAdd(current?.failedSessions ?? 0, unexplained).value,
        category: "unknown",
      });
    }
  }
  return [...totals.values()];
}

export function failureCategory(resultType: string): TlsFailureCategory {
  if (mtaStsPolicyFailures.has(resultType)) return "mta-sts-policy";
  if (deliveryPathFailures.has(resultType)) return "delivery-path";
  if (unrelatedPolicyFailures.has(resultType)) return "unrelated-policy";
  return "unknown";
}

function summarizeFailures(
  failures: readonly ClassifiedTlsPolicyFailure[],
): TlsPolicyFailureSummary {
  const summary = {
    policyAttributable: 0,
    deliveryPath: 0,
    unrelatedPolicy: 0,
    unknown: 0,
  };
  for (const failure of failures) {
    if (failure.category === "mta-sts-policy") {
      summary.policyAttributable = saturatingAdd(
        summary.policyAttributable,
        failure.failedSessions,
      ).value;
    } else if (failure.category === "delivery-path") {
      summary.deliveryPath = saturatingAdd(summary.deliveryPath, failure.failedSessions).value;
    } else if (failure.category === "unrelated-policy") {
      summary.unrelatedPolicy = saturatingAdd(
        summary.unrelatedPolicy,
        failure.failedSessions,
      ).value;
    } else {
      summary.unknown = saturatingAdd(summary.unknown, failure.failedSessions).value;
    }
  }
  return summary;
}

function availability(periods: readonly CorrelatedTlsPolicyPeriod[]): PolicyEvidenceAvailability {
  if (periods.length === 0) return "no-reports";
  if (periods.some(({ attribution }) => attribution === "ambiguous")) return "ambiguous";
  if (periods.some(({ attribution }) => attribution === "not-served")) return "not-served";
  return "available";
}

function enforceEvidence(
  versions: readonly ServedMtaStsPolicyVersion[],
  observations: readonly TlsPolicyReportObservation[],
  periods: readonly CorrelatedTlsPolicyPeriod[],
  evidenceAvailability: PolicyEvidenceAvailability,
  truncated: boolean,
): TestingToEnforceEvidence {
  const current = versions.at(-1);
  if (truncated) {
    return cannotEvaluate(
      current?.policyId ?? null,
      "TLS policy effectiveness evidence exceeded the 5,000-row query limit and was truncated.",
    );
  }
  if (evidenceAvailability === "no-reports") {
    return cannotEvaluate(null, "No TLS-RPT submissions were observed.");
  }
  if (current === undefined) {
    return cannotEvaluate(null, "No served MTA-STS policy version is available to correlate.");
  }
  if (current.mode === "enforce") {
    return {
      state: "already-enforced",
      policyId: current.policyId,
      reasons: ["The latest served policy is already in enforce mode."],
    };
  }
  if (current.mode !== "testing") {
    return {
      state: "not-ready",
      policyId: current.policyId,
      reasons: ["The latest served policy is not in testing mode."],
    };
  }
  const currentCandidateIndexes = periods.flatMap((period, index) =>
    period.candidatePolicies.some(({ policyId }) => policyId === current.policyId) ? [index] : [],
  );
  if (currentCandidateIndexes.some((index) => periods[index]?.attribution === "ambiguous")) {
    return cannotEvaluate(
      current.policyId,
      "The TLS-RPT periods cannot be attributed to one served policy version.",
    );
  }
  const currentIndexes = currentCandidateIndexes.filter(
    (index) => periods[index]?.attribution === "available",
  );
  const currentPeriods = currentIndexes.flatMap((index) => {
    const period = periods[index];
    return period === undefined ? [] : [period];
  });
  if (currentPeriods.length === 0) {
    return cannotEvaluate(current.policyId, "No TLS-RPT period correlates to the latest policy.");
  }
  const currentObservations = currentIndexes.flatMap((index) => {
    const observation = observations[index];
    return observation === undefined ? [] : [observation];
  });
  const currentFailures = summarizeFailures(classifyFailures(currentObservations));
  if (currentFailures.unknown > 0 || currentFailures.unrelatedPolicy > 0) {
    return cannotEvaluate(
      current.policyId,
      "Some reported failures cannot be evaluated as MTA-STS testing evidence.",
    );
  }
  const reasons: string[] = [];
  if (currentFailures.policyAttributable > 0) {
    reasons.push("MTA-STS policy failures were reported.");
  }
  if (currentFailures.deliveryPath > 0) reasons.push("TLS delivery-path failures were reported.");
  if (reasons.length > 0) return { state: "not-ready", policyId: current.policyId, reasons };
  if (!currentPeriods.some(({ successfulSessions }) => successfulSessions > 0)) {
    return cannotEvaluate(
      current.policyId,
      "No successful policy-compliant sessions were reported.",
    );
  }
  return {
    state: "ready-to-enforce",
    policyId: current.policyId,
    reasons: [
      "The latest testing policy has unambiguous successful TLS-RPT evidence and no reported failures.",
    ],
  };
}

function cannotEvaluate(policyId: string | null, reason: string): TestingToEnforceEvidence {
  return { state: "cannot-evaluate", policyId, reasons: [reason] };
}
