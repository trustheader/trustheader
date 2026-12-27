import {
  buildComplianceTrend,
  type ComplianceTrendRangeDays,
} from "../../analytics/compliance-trend";
import type { ApiAssessmentRun, ApiAssessmentRunSummary } from "../../api/repository";
import type { CheckCatalogueEntry } from "../../assessment/catalogue";
import {
  DKIM_SELECTOR_CATALOGUE,
  type DkimSelectorSweepHit,
} from "../../assessment/checks/dkim/selector-sweep";
import { scoreFindings } from "../../assessment/scoring";
import { addMessages, boundedMessageCount } from "../../data/message-counts";
import type { Finding, ReportInclusionMessageCounts } from "../../shared/types";
import type { OriginAwareComplianceTrendRow, SelectorPassRateBucketRow } from "./repository";
import type { SelectorSnapshotEvidence } from "./selector-health";
import type {
  AssessmentCatalogueView,
  AssessmentDetailView,
  AssessmentFindingCategory,
  AssessmentFindingGroup,
  AssessmentFindingSeverity,
  AssessmentFindingView,
  AssessmentHistoryItem,
  ComplianceTrendResponse,
  SelectorAssessmentInput,
  SelectorDiscoverySource,
  SelectorDnsState,
  SelectorHealthItem,
  SelectorHealthResponse,
  SelectorKeyStrength,
  SelectorPassRatePoint,
} from "./types";

const severityOrder: Readonly<Record<AssessmentFindingSeverity, number>> = {
  critical: 0,
  warn: 1,
  info: 2,
};

const statusOrder = {
  fail: 0,
  error: 1,
  warn: 2,
  skipped: 3,
  info: 4,
  pass: 5,
} as const;

export function projectAssessmentHistory(
  runs: readonly ApiAssessmentRunSummary[],
): readonly AssessmentHistoryItem[] {
  const groups: { run: ApiAssessmentRunSummary; repeatCount: number }[] = [];
  for (const run of runs) {
    const current = groups.at(-1);
    if (
      current !== undefined &&
      run.finishedAt !== null &&
      current.run.finishedAt !== null &&
      equivalentAssessmentSummary(current.run, run)
    ) {
      current.repeatCount += 1;
      continue;
    }
    groups.push({ run, repeatCount: 1 });
  }
  return Object.freeze(
    groups.map(({ run, repeatCount }, index) => {
      // A failed run has no score, so compare against the last scored posture.
      const previous = groups.slice(index + 1).find((group) => group.run.score !== null)?.run;
      return Object.freeze({
        runId: run.id,
        policyDomain: run.policyDomain,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        score: run.score,
        grade: run.grade,
        outcome: run.outcome,
        errorCode: run.errorCode,
        scoreChange:
          run.score === null || previous?.score === null || previous === undefined
            ? null
            : round(run.score - previous.score),
        repeatCount,
      });
    }),
  );
}

function equivalentAssessmentSummary(
  left: ApiAssessmentRunSummary,
  right: ApiAssessmentRunSummary,
): boolean {
  return (
    left.policyDomain === right.policyDomain &&
    left.score === right.score &&
    left.grade === right.grade &&
    left.outcome === right.outcome &&
    left.errorCode === right.errorCode
  );
}

export function projectAssessmentDetail(
  run: ApiAssessmentRun,
  catalogue: readonly CheckCatalogueEntry[],
): AssessmentDetailView {
  const catalogueById = new Map(catalogue.map((entry) => [entry.id, entry]));
  const findings = run.findings.map((finding) => {
    const entry = catalogueById.get(finding.checkId);
    const category = entry?.category ?? categoryFromCheckId(finding.checkId);
    return Object.freeze({
      checkId: finding.checkId,
      category,
      title: entry?.title ?? finding.checkId,
      status: finding.status,
      severity: finding.severity,
      observed: finding.observed,
      expected: finding.expected,
      detail: finding.detail,
      skipReason:
        finding.status === "skipped" ? (finding.detail ?? "No skip reason was recorded.") : null,
      remediation:
        entry?.remediation ??
        "No remediation is available because this historical check is not present in the current catalogue.",
      catalogueAnchor: catalogueAnchor(finding.checkId),
    } satisfies AssessmentFindingView);
  });
  const groups = groupFindings(findings);
  const weighted = run.findings.map((finding) => ({
    finding: finding satisfies Finding,
    severity: finding.severity,
  }));
  const derivedScore = scoreFindings(weighted);

  return Object.freeze({
    runId: run.id,
    policyDomain: run.policyDomain,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    outcome: run.outcome,
    errorCode: run.errorCode,
    score: Object.freeze({
      recordedScore: run.score,
      derivedScore: derivedScore.score,
      grade: derivedScore.grade ?? run.grade,
      earnedWeight: derivedScore.earnedWeight,
      availableWeight: derivedScore.availableWeight,
      skippedCount: derivedScore.components.filter((component) => !component.included).length,
      components: Object.freeze(
        derivedScore.components.map((component) =>
          Object.freeze({
            checkId: component.checkId,
            status: component.status,
            severity: component.severity,
            weight: component.weight,
            earnedWeight: component.earnedWeight,
            included: component.included,
          }),
        ),
      ),
    }),
    groups,
    catalogue: Object.freeze(
      findings.map((finding) => catalogueView(finding, catalogueById.get(finding.checkId))),
    ),
  });
}

export function projectSelectorHealth(
  policyDomain: string,
  rows: readonly SelectorPassRateBucketRow[],
  assessments: readonly SelectorAssessmentInput[] = [],
  catalogueHits: readonly DkimSelectorSweepHit[] = [],
  snapshotEvidence: readonly SelectorSnapshotEvidence[] = [],
): SelectorHealthResponse {
  const domain = requiredDomain(policyDomain);
  const bySelector = new Map<string, MutableSelector>();
  for (const row of rows) {
    const selector = requiredSelector(row.selector);
    const state = selectorState(bySelector, selector);
    state.discoverySources.add("report-observed");
    state.sourceIps.add(row.sourceIp);
    state.firstSeen = minimum(state.firstSeen, row.firstSeen);
    state.lastSeen = maximum(state.lastSeen, row.lastSeen);
    addCounts(state, row);
    addInclusionMessages(
      state.reportInclusionMessageCounts,
      row.inclusionOrigin ?? "unassessed",
      row.totalMessages,
    );
    const bucket = state.history.get(row.bucketDate) ?? {
      passWeight: 0,
      totalWeight: 0,
    };
    addCounts(bucket, row);
    state.history.set(row.bucketDate, bucket);
  }

  const assessmentsBySelector = new Map<string, SelectorAssessmentInput>();
  for (const assessment of assessments) {
    if (requiredDomain(assessment.domain) !== domain) {
      throw new Error("Selector assessment crossed its policy-domain boundary");
    }
    const selector = requiredSelector(assessment.selector);
    assessmentsBySelector.set(selector, assessment);
    const state = selectorState(bySelector, selector);
    state.discoverySources.add("report-observed");
    for (const sourceIp of assessment.sourceIps) state.sourceIps.add(sourceIp);
    state.firstSeen = minimum(state.firstSeen, assessment.firstSeen);
    state.lastSeen = maximum(state.lastSeen, assessment.lastSeen);
  }

  const catalogueHitsBySelector = new Map<string, DkimSelectorSweepHit>();
  for (const hit of catalogueHits) {
    const selector = requiredSelector(hit.selector);
    if (hit.dnsName !== `${selector}._domainkey.${domain}`) {
      throw new Error("Selector catalogue result crossed its policy-domain boundary");
    }
    catalogueHitsBySelector.set(selector, hit);
    selectorState(bySelector, selector).discoverySources.add("catalogue-probe");
  }

  const evidenceBySelector = new Map<string, SelectorSnapshotEvidence>();
  for (const evidence of snapshotEvidence) {
    const selector = requiredSelector(evidence.selector);
    evidenceBySelector.set(selector, evidence);
    const state = selectorState(bySelector, selector);
    const discoveredBy: unknown = evidence.discoveredBy;
    if (discoveredBy === "observed-in-report") {
      state.discoverySources.add("report-observed");
    } else if (discoveredBy === "operator") {
      state.discoverySources.add("operator");
    } else if (discoveredBy === "catalogue") {
      state.discoverySources.add("catalogue-probe");
    }
  }

  const selectors = [...bySelector.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([selector, state]) =>
      selectorHealthItem(
        domain,
        selector,
        state,
        assessmentsBySelector.get(selector),
        catalogueHitsBySelector.get(selector),
        evidenceBySelector.get(selector),
      ),
    );

  return Object.freeze({
    policyDomain: domain,
    catalogueCoverage: Object.freeze({
      method: "selector-catalogue" as const,
      ...DKIM_SELECTOR_CATALOGUE.coverage,
    }),
    selectors: Object.freeze(selectors),
  });
}

export function projectComplianceTrend(
  policyDomain: string,
  rows: readonly OriginAwareComplianceTrendRow[],
  options: {
    readonly rangeDays: ComplianceTrendRangeDays;
    readonly endDate: string;
  },
): ComplianceTrendResponse {
  const points = buildComplianceTrend(rows, options);
  const reportInclusionMessageCounts = inclusionCounts(rows, options);
  return Object.freeze({
    policyDomain: requiredDomain(policyDomain),
    rangeDays: options.rangeDays,
    endDate: options.endDate,
    coverage: Object.freeze({
      bestEffort: true as const,
      limitation:
        "Aggregate-report coverage is best-effort and is commonly around 80% of real traffic. Missing days are shown as gaps.",
      reportInclusionMessageCounts,
      operatorIncludedNotAuthentic:
        "Operator-included reports are review decisions, not authentic receipt verdicts.",
    }),
    points,
  });
}

function groupFindings(
  findings: readonly AssessmentFindingView[],
): readonly AssessmentFindingGroup[] {
  const grouped = new Map<AssessmentFindingCategory, AssessmentFindingView[]>();
  for (const finding of findings) {
    const group = grouped.get(finding.category) ?? [];
    group.push(finding);
    grouped.set(finding.category, group);
  }
  return Object.freeze(
    [...grouped.entries()]
      .map(([category, categoryFindings]) => ({
        category,
        findings: Object.freeze(categoryFindings.sort(compareFindings)),
      }))
      .sort((left, right) => {
        const leftSeverity = severityOrder[left.findings[0]?.severity ?? "info"];
        const rightSeverity = severityOrder[right.findings[0]?.severity ?? "info"];
        return leftSeverity - rightSeverity || left.category.localeCompare(right.category);
      })
      .map((group) => Object.freeze(group)),
  );
}

function compareFindings(left: AssessmentFindingView, right: AssessmentFindingView): number {
  return (
    severityOrder[left.severity] - severityOrder[right.severity] ||
    statusOrder[left.status] - statusOrder[right.status] ||
    left.checkId.localeCompare(right.checkId)
  );
}

function catalogueView(
  finding: AssessmentFindingView,
  entry: CheckCatalogueEntry | undefined,
): AssessmentCatalogueView {
  return Object.freeze({
    checkId: finding.checkId,
    anchor: finding.catalogueAnchor,
    category: finding.category,
    title: finding.title,
    severity: finding.severity,
    rationale: entry?.rationale ?? "This historical check is not present in the current catalogue.",
    remediation: finding.remediation,
    prerequisites: entry?.prerequisites ?? Object.freeze([]),
  });
}

function categoryFromCheckId(checkId: string): AssessmentFindingCategory {
  const prefix = checkId.split("-", 1)[0];
  return prefix === "spf" ||
    prefix === "dkim" ||
    prefix === "dmarc" ||
    prefix === "mx" ||
    prefix === "dnssec" ||
    prefix === "tls" ||
    prefix === "bimi" ||
    prefix === "hygiene"
    ? prefix
    : "unknown";
}

function catalogueAnchor(checkId: string): string {
  return `check-catalogue-${encodeURIComponent(checkId)}`;
}

interface MutableCounts {
  passWeight: number;
  totalWeight: number;
}

interface MutableSelector extends MutableCounts {
  readonly discoverySources: Set<SelectorDiscoverySource>;
  readonly sourceIps: Set<string>;
  firstSeen: number | null;
  lastSeen: number | null;
  readonly history: Map<string, MutableCounts>;
  readonly reportInclusionMessageCounts: {
    authenticallyIncluded: number;
    operatorIncluded: number;
    unassessed: number;
  };
}

function selectorState(
  bySelector: Map<string, MutableSelector>,
  selector: string,
): MutableSelector {
  const existing = bySelector.get(selector);
  if (existing !== undefined) return existing;
  const created: MutableSelector = {
    discoverySources: new Set(),
    sourceIps: new Set(),
    firstSeen: null,
    lastSeen: null,
    passWeight: 0,
    totalWeight: 0,
    history: new Map(),
    reportInclusionMessageCounts: {
      authenticallyIncluded: 0,
      operatorIncluded: 0,
      unassessed: 0,
    },
  };
  bySelector.set(selector, created);
  return created;
}

function selectorHealthItem(
  domain: string,
  selector: string,
  state: MutableSelector,
  assessment: SelectorAssessmentInput | undefined,
  catalogueHit: DkimSelectorSweepHit | undefined,
  evidence: SelectorSnapshotEvidence | undefined,
): SelectorHealthItem {
  const passRateHistory = Object.freeze(
    [...state.history.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, counts]) => {
        const bounded = boundedCounts(counts);
        return Object.freeze({
          date,
          passMessages: bounded.passMessages,
          totalMessages: bounded.totalMessages,
          passRate: rate(counts),
        } satisfies SelectorPassRatePoint);
      }),
  );
  const boundedTotals = boundedCounts(state);
  const snapshotState = selectorDnsState(evidence);
  const dnsState: SelectorDnsState =
    (snapshotState !== null && snapshotState !== "present" ? snapshotState : null) ??
    assessment?.posture ??
    (catalogueHit === undefined ? "not-assessed" : "present");
  return Object.freeze({
    selector,
    dnsName: `${selector}._domainkey.${domain}`,
    discoverySources: Object.freeze([...state.discoverySources].sort()),
    catalogueOperator: catalogueHit?.operator ?? null,
    sourceIps: Object.freeze([...state.sourceIps].sort()),
    firstSeen: state.firstSeen,
    lastSeen: state.lastSeen,
    passMessages: boundedTotals.passMessages,
    totalMessages: boundedTotals.totalMessages,
    reportInclusionMessageCounts: Object.freeze({ ...state.reportInclusionMessageCounts }),
    passRate: rate(state),
    passRateHistory,
    dnsState,
    dnsRecordMissing:
      state.discoverySources.has("report-observed") &&
      (dnsState === "missing" || dnsState === "absent"),
    snapshotEvidence: evidence ?? null,
    keyStrength: keyStrength(assessment, evidence),
    rotationStale: assessment?.stale ?? null,
    detail:
      assessment?.detail ??
      (catalogueHit === undefined
        ? "DNS posture has not been assessed for this selector."
        : "A best-effort catalogue probe found a valid DKIM record."),
    remediation: assessment?.remediation ?? null,
  });
}

function addInclusionMessages(
  counts: { authenticallyIncluded: number; operatorIncluded: number; unassessed: number },
  origin: "authentically-included" | "operator-included" | "unassessed",
  messages: number,
): void {
  if (origin === "authentically-included") {
    counts.authenticallyIncluded = addMessages(counts.authenticallyIncluded, messages);
  } else if (origin === "operator-included") {
    counts.operatorIncluded = addMessages(counts.operatorIncluded, messages);
  } else {
    counts.unassessed = addMessages(counts.unassessed, messages);
  }
}

function inclusionCounts(
  rows: readonly OriginAwareComplianceTrendRow[],
  options: { readonly rangeDays: ComplianceTrendRangeDays; readonly endDate: string },
): ReportInclusionMessageCounts {
  const counts = { authenticallyIncluded: 0, operatorIncluded: 0, unassessed: 0 };
  const end = Date.parse(`${options.endDate}T00:00:00.000Z`);
  const start = end - (options.rangeDays - 1) * 24 * 60 * 60 * 1_000;
  for (const row of rows) {
    const bucket = Date.parse(`${row.bucketDate}T00:00:00.000Z`);
    if (bucket < start || bucket > end) continue;
    const weightedMessages = row.messageCount * row.sampleInterval;
    if (!Number.isSafeInteger(weightedMessages)) {
      throw new Error("Compliance trend inclusion weight exceeds safe integer range.");
    }
    addInclusionMessages(counts, row.inclusionOrigin ?? "unassessed", weightedMessages);
  }
  return Object.freeze(counts);
}

function selectorDnsState(evidence: SelectorSnapshotEvidence | undefined): SelectorDnsState | null {
  if (evidence === undefined) return null;
  if (evidence.state === "absent") return "absent";
  if (evidence.state === "unresolved") return "unresolved";
  if (evidence.state === "ambiguous") return "ambiguous";
  return evidence.isRevoked === true ? "revoked" : "present";
}

function keyStrength(
  assessment: SelectorAssessmentInput | undefined,
  evidence: SelectorSnapshotEvidence | undefined,
): SelectorKeyStrength {
  if (evidence?.keyType !== null && evidence?.keyType !== undefined && evidence.keyBits !== null) {
    return Object.freeze({
      keyType: evidence.keyType,
      bits: evidence.keyBits,
      label: `${keyTypeLabel(evidence.keyType)} ${String(evidence.keyBits)}-bit`,
    });
  }
  const key = assessment?.key;
  if (key?.status === "valid" && key.bits !== null) {
    return Object.freeze({
      keyType: key.keyType,
      bits: key.bits,
      label: `${keyTypeLabel(key.keyType)} ${String(key.bits)}-bit`,
    });
  }
  if (evidence !== undefined) {
    return Object.freeze({
      keyType: evidence.keyType,
      bits: evidence.keyBits,
      label: "Not available",
    });
  }
  return Object.freeze({
    keyType: key?.keyType ?? null,
    bits: null,
    label: "Not available",
  });
}

function keyTypeLabel(keyType: string): string {
  if (keyType === "rsa") return "RSA";
  if (keyType === "ed25519") return "Ed25519";
  return keyType.toUpperCase();
}

function addCounts(target: MutableCounts, row: SelectorPassRateBucketRow): void {
  if (
    !Number.isSafeInteger(row.passMessages) ||
    !Number.isSafeInteger(row.totalMessages) ||
    row.passMessages < 0 ||
    row.totalMessages < 0 ||
    row.passMessages > row.totalMessages
  ) {
    throw new Error("Selector pass-rate counts are invalid");
  }
  const hasWeights = row.passMessageWeight !== undefined || row.totalMessageWeight !== undefined;
  const passWeight = hasWeights ? row.passMessageWeight : row.passMessages;
  const totalWeight = hasWeights ? row.totalMessageWeight : row.totalMessages;
  if (
    !isNonNegativeMessageWeight(passWeight) ||
    !isNonNegativeMessageWeight(totalWeight) ||
    passWeight > totalWeight
  ) {
    throw new Error("Selector pass-rate counts are invalid");
  }
  target.passWeight += passWeight;
  target.totalWeight += totalWeight;
}

function boundedCounts(counts: MutableCounts): {
  readonly passMessages: number;
  readonly totalMessages: number;
} {
  const totalMessages = boundedMessageCount(counts.totalWeight);
  const passMessages =
    counts.totalWeight <= Number.MAX_SAFE_INTEGER
      ? boundedMessageCount(counts.passWeight)
      : Math.min(
          totalMessages,
          boundedMessageCount(Math.round((counts.passWeight / counts.totalWeight) * totalMessages)),
        );
  return { passMessages, totalMessages };
}

function isNonNegativeMessageWeight(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return false;
  }
  return value > Number.MAX_SAFE_INTEGER || Number.isSafeInteger(value);
}

function rate(counts: MutableCounts): number | null {
  return counts.totalWeight === 0 ? null : round((counts.passWeight / counts.totalWeight) * 100);
}

function minimum(current: number | null, value: number): number {
  return current === null ? value : Math.min(current, value);
}

function maximum(current: number | null, value: number): number {
  return current === null ? value : Math.max(current, value);
}

function requiredDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (normalized === "") throw new Error("policyDomain is required");
  return normalized;
}

function requiredSelector(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized === "") throw new Error("Selector is required");
  return normalized;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
