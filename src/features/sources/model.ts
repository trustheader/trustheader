import type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";

export type EvaluatedResult = string;

export interface SourceEnrichment {
  readonly ip: string;
  readonly ptr: string | null;
  readonly fcrdnsOk: boolean | null;
  readonly asn: number | null;
  readonly networkOperator: string | null;
  readonly providerKey: string | null;
  readonly automaticClassification: string | null;
  readonly firstSeen: string;
  readonly lastSeen: string;
}

export interface SourceAuthResult {
  readonly domain: string;
  readonly selector: string | null;
  readonly scope: string | null;
  readonly result: string;
  readonly humanResult: string | null;
}

export interface PresentedOverrideReason {
  readonly value: string;
  readonly name: string;
  readonly meaning: string;
  readonly recognised: boolean;
  readonly comment: string | null;
}

export interface SourceHistoryPoint {
  readonly rowId: number;
  readonly reportId: number;
  readonly policyDomain: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly messageCount: number;
  readonly disposition: string;
  readonly dkimEvaluated: EvaluatedResult;
  readonly spfEvaluated: EvaluatedResult;
  readonly dkimAuthResults: readonly SourceAuthResult[];
  readonly spfAuthResults: readonly SourceAuthResult[];
  readonly overrideReasons: readonly PresentedOverrideReason[];
  /** Legacy observations omit this field and are rendered as unassessed. */
  readonly inclusionOrigin?: ReportInclusionOrigin;
}

export interface SourceSelectorObservation {
  readonly domain: string;
  readonly selector: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly results: readonly string[];
}

export interface SourceLabel {
  readonly label: string;
  readonly note: string | null;
  readonly isApproved: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** What the operator decided about a source address. A named source can also be suspicious. */
export type SourceDecision = "uncategorized" | "authorized" | "forwarder" | "unauthorized";

export type ForwardingVerdict = "confirmed" | "rejected";

export interface SourceDecisionRecord {
  readonly sourceIp: string;
  readonly decision: SourceDecision;
  readonly tags: readonly string[];
  readonly note: string | null;
  readonly mutedUntil: string | null;
  readonly forwardingVerdict: ForwardingVerdict | null;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

export interface SourceDecisionHistoryEntry {
  readonly at: string;
  readonly by: string;
  readonly fromDecision: SourceDecision;
  readonly toDecision: SourceDecision;
  readonly tagsAdded: readonly string[];
  readonly tagsRemoved: readonly string[];
  readonly noteChanged: boolean;
  readonly mutedUntil: string | null;
  readonly forwardingVerdict: ForwardingVerdict | null;
}

export interface SourceDecisionMutationResult {
  readonly decision: SourceDecisionRecord;
  readonly history: readonly SourceDecisionHistoryEntry[];
}

export interface SourceDrilldownData {
  readonly source: SourceEnrichment;
  readonly history: readonly SourceHistoryPoint[];
  readonly selectors: readonly SourceSelectorObservation[];
  readonly labels: readonly SourceLabel[];
  readonly historyScope: "retained-detail-window";
  readonly detailTruncated: boolean;
}

export type ForwardingLabel = "likely-forwarded" | "likely-unauthorised" | "inconclusive";

export type ForwardingConfidence = "high" | "medium" | "low";

export interface ForwardingAssessment {
  readonly label: ForwardingLabel;
  readonly confidence: ForwardingConfidence;
  readonly signals: readonly string[];
  readonly likelyForwardedMessages: number;
  readonly likelyUnauthorisedMessages: number;
  readonly evaluatedFailureMessages: number;
  readonly periodsObserved: number;
}

export type SourceClassification = "authorised-sender" | "forwarder" | "misconfigured" | "unknown";

export interface SourceClassificationInput {
  readonly forwarding: ForwardingAssessment;
  readonly fcrdnsOk: boolean | null;
  readonly knownForwarder: boolean;
  /** A durable operator decision supplied by the persistence/API boundary. */
  readonly operatorOverride: SourceClassification | null;
}

export interface SourceClassificationAssessment {
  readonly classification: SourceClassification;
  readonly confidence: ForwardingConfidence;
  readonly signals: readonly string[];
  readonly inferred: boolean;
  readonly falsePositiveRisk: string;
}

export interface SourceInventoryItem extends SourceEnrichment {
  readonly messageCount: number;
  /** Message totals by the decision that admitted the source evidence. */
  readonly authenticityOrigins?: ReportInclusionMessageCounts;
}

export type AsnFilter = "all" | "unenriched" | number;

export interface SourceAsnGroup {
  readonly key: string;
  readonly asn: number | null;
  readonly networkOperator: string | null;
  readonly sources: readonly SourceInventoryItem[];
  readonly messageCount: number;
}

const overridePresentations: Readonly<
  Record<string, { readonly name: string; readonly meaning: string }>
> = {
  forwarded: {
    name: "Forwarded message",
    meaning:
      "The receiver identified forwarding as the reason it did not apply the published policy.",
  },
  local_policy: {
    name: "Receiver policy",
    meaning: "The receiver applied its own local policy instead of the domain policy.",
  },
  mailing_list: {
    name: "Mailing list",
    meaning: "The receiver identified mailing-list handling as the reason for the override.",
  },
  sampled_out: {
    name: "Policy sampling",
    meaning:
      "The receiver did not apply the policy because this message was outside the sampled percentage.",
  },
  trusted_forwarder: {
    name: "Trusted forwarder",
    meaning: "The receiver treated the source as a trusted forwarding service.",
  },
  other: {
    name: "Other receiver reason",
    meaning: "The receiver supplied a reason outside the more specific standard categories.",
  },
};

const forwardingOverrideValues = new Set(["forwarded", "mailing_list", "trusted_forwarder"]);

export function presentOverrideReason(
  value: string,
  comment: string | null,
): PresentedOverrideReason {
  const normalized = value.trim().toLowerCase();
  const presentation = overridePresentations[normalized];

  if (presentation === undefined) {
    return Object.freeze({
      value,
      name: `Unrecognised override: ${value}`,
      meaning:
        "The receiver supplied this value. It is shown verbatim because unknown override values must not be hidden.",
      recognised: false,
      comment,
    });
  }

  return Object.freeze({
    value,
    name: presentation.name,
    meaning: presentation.meaning,
    recognised: true,
    comment,
  });
}

export function assessForwarding(history: readonly SourceHistoryPoint[]): ForwardingAssessment {
  let likelyForwardedMessages = 0;
  let likelyUnauthorisedMessages = 0;
  let evaluatedFailureMessages = 0;
  let corroboratingOverrideMessages = 0;
  const periods = new Set<string>();

  for (const point of history) {
    const dkim = point.dkimEvaluated.toLowerCase();
    const spf = point.spfEvaluated.toLowerCase();
    const failed = dkim === "fail" || spf === "fail";
    if (!failed) continue;

    evaluatedFailureMessages += point.messageCount;
    periods.add(`${String(point.periodStart)}:${String(point.periodEnd)}`);

    if (dkim === "pass" && spf === "fail") {
      likelyForwardedMessages += point.messageCount;
      if (
        point.overrideReasons.some((reason) =>
          forwardingOverrideValues.has(reason.value.trim().toLowerCase()),
        )
      ) {
        corroboratingOverrideMessages += point.messageCount;
      }
    } else if (dkim === "fail" && spf === "fail") {
      likelyUnauthorisedMessages += point.messageCount;
    }
  }

  const periodsObserved = periods.size;
  const forwardedShare = ratio(likelyForwardedMessages, evaluatedFailureMessages);
  const unauthorisedShare = ratio(likelyUnauthorisedMessages, evaluatedFailureMessages);
  const signals: string[] = [];
  let label: ForwardingLabel = "inconclusive";
  let confidence: ForwardingConfidence = "low";

  if (forwardedShare >= 0.6) {
    label = "likely-forwarded";
    signals.push(
      `${formatPercent(forwardedShare)} of evaluated failure traffic passed aligned DKIM while aligned SPF failed.`,
    );
    if (periodsObserved >= 2) {
      signals.push(`The pattern recurred across ${String(periodsObserved)} reporting periods.`);
    }
    if (corroboratingOverrideMessages > 0) {
      signals.push(
        `Receiver override reasons corroborated ${String(corroboratingOverrideMessages)} messages in the forwarding pattern.`,
      );
    }
    confidence =
      forwardedShare >= 0.8 && periodsObserved >= 3 && corroboratingOverrideMessages > 0
        ? "high"
        : periodsObserved >= 2 || corroboratingOverrideMessages > 0
          ? "medium"
          : "low";
  } else if (unauthorisedShare >= 0.6) {
    label = "likely-unauthorised";
    signals.push(
      `${formatPercent(unauthorisedShare)} of evaluated failure traffic failed both aligned DKIM and aligned SPF.`,
    );
    if (likelyForwardedMessages > 0) {
      signals.push(
        `${String(likelyForwardedMessages)} messages still matched the forwarding pattern and remain separated from this group.`,
      );
    }
    confidence = unauthorisedShare >= 0.8 && periodsObserved >= 2 ? "medium" : "low";
  } else {
    signals.push(
      evaluatedFailureMessages === 0
        ? "No evaluated authentication failures were present in the retained detail window."
        : "Neither failure pattern accounts for enough traffic to classify this source honestly.",
    );
  }

  signals.push(
    "Aggregate reports do not include message headers, so this classification is a heuristic rather than proof.",
  );

  return Object.freeze({
    label,
    confidence,
    signals: Object.freeze(signals),
    likelyForwardedMessages,
    likelyUnauthorisedMessages,
    evaluatedFailureMessages,
    periodsObserved,
  });
}

/**
 * A deliberately conservative source classifier. Aggregate reports cannot
 * prove origin, so unknown is a successful and often safest outcome.
 */
export function classifySource(input: SourceClassificationInput): SourceClassificationAssessment {
  if (input.operatorOverride !== null) {
    return Object.freeze({
      classification: input.operatorOverride,
      confidence: "high",
      signals: Object.freeze([
        `Operator override classified this source as ${input.operatorOverride}.`,
      ]),
      inferred: false,
      falsePositiveRisk:
        "The displayed classification is an operator decision, not an automated claim.",
    });
  }

  if (input.knownForwarder || input.forwarding.label === "likely-forwarded") {
    const contradictoryEvidence =
      input.knownForwarder && input.forwarding.label === "likely-unauthorised";
    return Object.freeze({
      classification: "forwarder",
      confidence: contradictoryEvidence
        ? "low"
        : input.knownForwarder || input.forwarding.confidence === "high"
          ? "high"
          : input.forwarding.confidence,
      signals: Object.freeze([
        ...(input.knownForwarder
          ? [
              contradictoryEvidence
                ? "Known forwarding infrastructure is recorded, but current authentication evidence contradicts that classification."
                : "Known forwarding infrastructure corroborates this classification.",
            ]
          : []),
        ...input.forwarding.signals,
      ]),
      inferred: true,
      falsePositiveRisk:
        "Forwarding is an inference from aggregate-report evidence and can be wrong without message headers.",
    });
  }

  if (
    input.forwarding.label === "likely-unauthorised" &&
    input.forwarding.confidence !== "low" &&
    input.fcrdnsOk === false
  ) {
    return Object.freeze({
      classification: "misconfigured",
      confidence: "low",
      signals: Object.freeze([
        ...input.forwarding.signals,
        "Forward-confirmed reverse DNS is absent; this corroborates a delivery configuration problem but does not prove it.",
      ]),
      inferred: true,
      falsePositiveRisk:
        "Both authentication mechanisms failing can still be forwarding, backscatter, or an incomplete report window.",
    });
  }

  return Object.freeze({
    classification: "unknown",
    confidence: "low",
    signals: Object.freeze([
      ...input.forwarding.signals,
      input.forwarding.evaluatedFailureMessages === 0
        ? "Unknown is retained because no evaluated authentication failures were available to classify this source."
        : "Unknown is retained because sparse authentication failures can be forwarding, backscatter, or misconfiguration.",
    ]),
    inferred: true,
    falsePositiveRisk:
      "Do not treat an isolated authentication failure or a missing PTR as evidence of malicious traffic.",
  });
}

export function availableAsnFilters(sources: readonly SourceInventoryItem[]): readonly AsnFilter[] {
  const asns = [...new Set(sources.flatMap((source) => source.asn ?? []))].sort(
    (left, right) => left - right,
  );
  const filters: AsnFilter[] = ["all", ...asns];
  if (sources.some((source) => source.asn === null)) filters.push("unenriched");
  return Object.freeze(filters);
}

export function groupSourcesByAsn(
  sources: readonly SourceInventoryItem[],
  filter: AsnFilter,
): readonly SourceAsnGroup[] {
  const filtered = sources.filter((source) => {
    if (filter === "all") return true;
    if (filter === "unenriched") return source.asn === null;
    return source.asn === filter;
  });
  const groups = new Map<string, SourceInventoryItem[]>();

  for (const source of filtered) {
    const key = source.asn === null ? "unenriched" : `asn:${String(source.asn)}`;
    const group = groups.get(key) ?? [];
    group.push(source);
    groups.set(key, group);
  }

  return Object.freeze(
    [...groups.entries()]
      .map(([key, groupSources]) => {
        const first = groupSources[0];
        return Object.freeze({
          key,
          asn: first?.asn ?? null,
          networkOperator: first?.networkOperator ?? null,
          sources: Object.freeze(
            [...groupSources].sort((left, right) => right.messageCount - left.messageCount),
          ),
          messageCount: groupSources.reduce((sum, source) => sum + source.messageCount, 0),
        });
      })
      .sort((left, right) => right.messageCount - left.messageCount),
  );
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}
