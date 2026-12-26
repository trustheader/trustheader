import { addMessages, boundedMessageCount } from "../../data/message-counts";
import type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";
import type {
  AlignmentBreakdown,
  AlignmentBucketKey,
  AlignmentDetail,
  AlignmentObservation,
  FailureReportInput,
  FailureReportProjection,
  ReportBrowserFilters,
  ReportBrowserItem,
  SourceObservation,
  SourceVolumeProjection,
  SourceVolumeRow,
} from "./models";

type MutableOriginCounts = {
  -readonly [Key in keyof ReportInclusionMessageCounts]: ReportInclusionMessageCounts[Key];
};

const bucketOrder: readonly AlignmentBucketKey[] = ["both", "dkim-only", "spf-only", "neither"];

const bucketLabels: Readonly<Record<AlignmentBucketKey, string>> = {
  both: "DKIM and SPF",
  "dkim-only": "DKIM only",
  "spf-only": "SPF only",
  neither: "Neither",
  unknown: "Unknown",
};

export function rankSourceVolumes(
  observations: readonly SourceObservation[],
  options: {
    readonly maxRows: number;
    readonly sourceHref?: (sourceIp: string) => string | null;
  },
): SourceVolumeProjection {
  if (!Number.isSafeInteger(options.maxRows) || options.maxRows < 1) {
    throw new Error("maxRows must be a positive safe integer");
  }

  const bySource = new Map<
    string,
    Omit<SourceVolumeRow, "alignedPassRate" | "sourceHref" | "authenticityOrigins">
  >();
  const originsBySource = new Map<string, ReportInclusionMessageCounts>();
  let hasOrigins = false;
  for (const observation of observations) {
    assertMessageCount(observation.count);
    if (observation.inclusionOrigin !== undefined) {
      assertInclusionOrigin(observation.inclusionOrigin);
      hasOrigins = true;
      addOriginCount(
        originsBySource,
        observation.sourceIp,
        observation.inclusionOrigin,
        observation.count,
      );
    }
    const current = bySource.get(observation.sourceIp) ?? {
      sourceIp: observation.sourceIp,
      providerName: observation.providerName,
      totalMessages: 0,
      passMessages: 0,
      failMessages: 0,
      unknownMessages: 0,
    };
    const outcome = evaluatedOutcome(observation.dkimEvaluated, observation.spfEvaluated);
    bySource.set(observation.sourceIp, {
      ...current,
      providerName: current.providerName ?? observation.providerName,
      totalMessages: current.totalMessages + observation.count,
      passMessages: current.passMessages + (outcome === "pass" ? observation.count : 0),
      failMessages: current.failMessages + (outcome === "fail" ? observation.count : 0),
      unknownMessages: current.unknownMessages + (outcome === "unknown" ? observation.count : 0),
    });
  }

  const ranked = [...bySource.values()]
    .sort(
      (left, right) =>
        right.totalMessages - left.totalMessages || left.sourceIp.localeCompare(right.sourceIp),
    )
    .map((row): SourceVolumeRow => {
      const authenticityOrigins = originsBySource.get(row.sourceIp);
      return {
        ...row,
        totalMessages: boundedMessageCount(row.totalMessages),
        passMessages: boundedMessageCount(row.passMessages),
        failMessages: boundedMessageCount(row.failMessages),
        unknownMessages: boundedMessageCount(row.unknownMessages),
        alignedPassRate: percentage(row.passMessages, row.passMessages + row.failMessages),
        sourceHref: options.sourceHref?.(row.sourceIp) ?? null,
        ...(hasOrigins && authenticityOrigins === undefined
          ? { authenticityOrigins: emptyOriginCounts() }
          : {}),
        ...(authenticityOrigins === undefined ? {} : { authenticityOrigins }),
      };
    });
  const rows = ranked.slice(0, options.maxRows);
  const hidden = ranked.slice(options.maxRows);

  const longTailOrigins = hasOrigins
    ? hidden.reduce(
        (totals, row) => addOriginTotals(totals, originsBySource.get(row.sourceIp)),
        emptyOriginCounts(),
      )
    : undefined;
  return {
    rows,
    longTail:
      hidden.length === 0
        ? null
        : {
            sourceCount: hidden.length,
            totalMessages: sum(hidden, "totalMessages"),
            passMessages: sum(hidden, "passMessages"),
            failMessages: sum(hidden, "failMessages"),
            unknownMessages: sum(hidden, "unknownMessages"),
            ...(longTailOrigins === undefined ? {} : { authenticityOrigins: longTailOrigins }),
          },
  };
}

export function buildAlignmentBreakdown(
  observations: readonly AlignmentObservation[],
): AlignmentBreakdown {
  const counts: Record<AlignmentBucketKey, number> = {
    both: 0,
    "dkim-only": 0,
    "spf-only": 0,
    neither: 0,
    unknown: 0,
  };
  const details: AlignmentDetail[] = [];
  const authenticityOrigins = emptyOriginCounts();
  let hasOrigins = false;

  for (const observation of observations) {
    assertMessageCount(observation.count);
    if (observation.inclusionOrigin !== undefined) {
      assertInclusionOrigin(observation.inclusionOrigin);
      hasOrigins = true;
      incrementOriginTotals(authenticityOrigins, observation.inclusionOrigin, observation.count);
    }
    const outcome = evaluatedOutcome(observation.dkimEvaluated, observation.spfEvaluated);
    const dkimPass = isPass(observation.dkimEvaluated);
    const spfPass = isPass(observation.spfEvaluated);
    const bucket = outcome === "unknown" ? "unknown" : alignmentBucket(dkimPass, spfPass);
    counts[bucket] += observation.count;
    details.push({
      ...observation,
      bucket,
      compliant: outcome === "unknown" ? null : outcome === "pass",
      explanation: explainAlignment(observation, dkimPass, spfPass, outcome),
    });
  }

  return {
    ...summariseAlignmentBuckets(counts),
    details,
    ...(hasOrigins ? { authenticityOrigins } : {}),
  };
}

export function summariseAlignmentBuckets(
  counts: Readonly<Record<AlignmentBucketKey, number>>,
): Omit<AlignmentBreakdown, "details" | "authenticityOrigins"> {
  const totalMessages = bucketOrder.reduce((total, key) => total + counts[key], counts.unknown);
  const compliantMessages = counts.both + counts["dkim-only"] + counts["spf-only"];
  const failedMessages = counts.neither;
  const unknownMessages = counts.unknown;
  const projectedBucketOrder =
    unknownMessages === 0 ? bucketOrder : [...bucketOrder, "unknown" as const];

  return {
    totalMessages: boundedMessageCount(totalMessages),
    compliantMessages: boundedMessageCount(compliantMessages),
    failedMessages: boundedMessageCount(failedMessages),
    unknownMessages: boundedMessageCount(unknownMessages),
    alignedPassRate: percentage(compliantMessages, compliantMessages + failedMessages),
    buckets: projectedBucketOrder.map((key) => ({
      key,
      label: bucketLabels[key],
      messageCount: boundedMessageCount(counts[key]),
      percentage: percentage(counts[key], totalMessages),
      compliant: key === "unknown" ? null : key !== "neither",
    })),
  };
}

function emptyOriginCounts(): MutableOriginCounts {
  return { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 };
}

function addOriginCount(
  bySource: Map<string, ReportInclusionMessageCounts>,
  sourceIp: string,
  origin: ReportInclusionOrigin,
  count: number,
): void {
  const totals = bySource.get(sourceIp) ?? emptyOriginCounts();
  incrementOriginTotals(totals, origin, count);
  bySource.set(sourceIp, totals);
}

function addOriginTotals(
  target: MutableOriginCounts,
  source: ReportInclusionMessageCounts | undefined,
): MutableOriginCounts {
  if (source === undefined) return target;
  target.authenticallyIncluded = addMessages(
    target.authenticallyIncluded,
    source.authenticallyIncluded,
  );
  target.operatorIncluded = addMessages(target.operatorIncluded, source.operatorIncluded);
  target.unassessed = addMessages(target.unassessed, source.unassessed);
  return target;
}

function incrementOriginTotals(
  totals: MutableOriginCounts,
  origin: ReportInclusionOrigin,
  count: number,
): void {
  const key =
    origin === "authentically-included"
      ? "authenticallyIncluded"
      : origin === "operator-included"
        ? "operatorIncluded"
        : "unassessed";
  totals[key] = addMessages(totals[key], count);
}

function assertInclusionOrigin(value: string): asserts value is ReportInclusionOrigin {
  if (
    value !== "authentically-included" &&
    value !== "operator-included" &&
    value !== "unassessed"
  ) {
    throw new Error("Report inclusion origin is invalid");
  }
}

export function filterReportBrowser(
  reports: readonly ReportBrowserItem[],
  filters: ReportBrowserFilters,
): readonly ReportBrowserItem[] {
  const policyDomain = normalizeFilter(filters.policyDomain);
  const reporter = normalizeFilter(filters.reporter);
  return reports.filter((report) => {
    if (policyDomain !== null && report.policyDomain.toLowerCase() !== policyDomain) return false;
    if (reporter !== null && !(report.reporterName ?? "").toLowerCase().includes(reporter))
      return false;
    if (filters.reportType !== undefined && report.reportType !== filters.reportType) return false;
    if (filters.periodStart !== undefined && report.periodEnd < filters.periodStart) return false;
    if (filters.periodEnd !== undefined && report.periodStart > filters.periodEnd) return false;
    return true;
  });
}

export function projectFailureReport(report: FailureReportInput): FailureReportProjection {
  const discarded = (reason: string) => ({
    state: "redacted" as const,
    retainedValue: null,
    reason,
  });
  const minimizedAddressDomain = (domain: string | null) =>
    domain === null
      ? ({ state: "not-present" } as const)
      : ({
          state: "redacted" as const,
          retainedValue: domain,
          reason: "The local-part was discarded on receipt.",
        } as const);
  return {
    ...report,
    title: report.sourceIp ?? "Unknown source",
    originalMailFrom: minimizedAddressDomain(report.originalMailFromDomain),
    originalRecipient: minimizedAddressDomain(report.originalRcptToDomain),
    messageBody: discarded("Message content was discarded on receipt."),
    subject: discarded("The subject was discarded on receipt."),
    unnamedHeaders: discarded(
      "Headers outside the authentication analysis set were discarded on receipt.",
    ),
  };
}

function explainAlignment(
  observation: AlignmentObservation,
  dkimPass: boolean,
  spfPass: boolean,
  outcome: "pass" | "fail" | "unknown",
): string {
  if (dkimPass && spfPass) {
    return "DKIM and SPF both authenticated and aligned with the visible From domain, so DMARC passes.";
  }
  if (dkimPass) {
    return "DKIM authenticated and aligned. SPF did not produce an aligned pass, but DMARC still passes because either mechanism is sufficient. This pattern is common after forwarding because the DKIM signature can survive while SPF follows the forwarding path.";
  }
  if (spfPass) {
    return "SPF authenticated and aligned. DKIM did not produce an aligned pass, but DMARC still passes because either mechanism is sufficient. SPF-only compliance is fragile because forwarding commonly changes the envelope path.";
  }
  if (outcome === "unknown") {
    return `${failureReason("DKIM", observation.rawDkim)} ${failureReason("SPF", observation.rawSpf)} At least one evaluated alignment value is unknown, so these messages are excluded from both pass and fail rates.`;
  }
  return `${failureReason("DKIM", observation.rawDkim)} ${failureReason("SPF", observation.rawSpf)} Neither mechanism produced an aligned pass, so DMARC fails.`;
}

function failureReason(
  mechanism: "DKIM" | "SPF",
  results: readonly { readonly result: string }[],
): string {
  if (results.some(({ result }) => isPass(result))) {
    return `${mechanism} authenticated, but its identifier did not align with the visible From domain.`;
  }
  if (results.length === 0) {
    return `No raw ${mechanism} authentication result was reported.`;
  }
  const values = [...new Set(results.map(({ result }) => result.toLowerCase()))];
  return `${mechanism} authentication did not pass (reported ${values.join(", ")}).`;
}

function alignmentBucket(dkimPass: boolean, spfPass: boolean): AlignmentBucketKey {
  if (dkimPass && spfPass) return "both";
  if (dkimPass) return "dkim-only";
  if (spfPass) return "spf-only";
  return "neither";
}

function normalizeFilter(value: string | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized.length === 0) return null;
  return normalized;
}

function isPass(value: string): boolean {
  return value.toLowerCase() === "pass";
}

function evaluatedOutcome(
  dkimEvaluated: string,
  spfEvaluated: string,
): "pass" | "fail" | "unknown" {
  const dkim = dkimEvaluated.toLowerCase();
  const spf = spfEvaluated.toLowerCase();
  if (dkim === "pass" || spf === "pass") return "pass";
  if (dkim === "fail" && spf === "fail") return "fail";
  return "unknown";
}

function assertMessageCount(count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("Message counts must be non-negative safe integers");
  }
}

function percentage(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : (numerator / denominator) * 100;
}

function sum(
  rows: readonly SourceVolumeRow[],
  field: "totalMessages" | "passMessages" | "failMessages" | "unknownMessages",
): number {
  return rows.reduce((total, row) => addMessages(total, row[field]), 0);
}
