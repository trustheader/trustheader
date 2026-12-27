import {
  type DmarcPolicy,
  type ParsedDmarcRecord,
  parseDmarcRecord,
} from "../../assessment/checks/dmarc/record";
import { addMessages } from "../../data/message-counts";
import type { ReportInclusionMessageCounts, ReportInclusionOrigin } from "../../shared/types";
import { blockerCountBySource, type SourceEntity } from "../sources/entities";
import {
  buildSenderInventory,
  type SenderInventory,
  type SenderInventoryInput,
  type SenderInventorySource,
} from "../sources/onboarding";
import {
  DEFAULT_STALLED_STAGE_DAYS,
  ENFORCEMENT_OBSERVATION_DAYS,
  type RolloutAssessment,
  type RolloutBlockedSpoofing,
  type RolloutBlocker,
  type RolloutDelegation,
  type RolloutImpactSender,
  type RolloutInventory,
  type RolloutNextAction,
  type RolloutObservationWindow,
  type RolloutPolicyImpact,
  type RolloutPolicyObservation,
  type RolloutPolicyRecord,
  type RolloutPolicyStep,
  type RolloutProjectionInput,
  type RolloutRemediationRecord,
  type RolloutReportObservation,
  type RolloutSenderRemediation,
  type RolloutSenderRemediationEvidence,
  type RolloutStage,
  type RolloutStageMechanism,
} from "./types";

interface NormalizedReportObservation {
  readonly sourceIp: string;
  readonly sender: string;
  readonly messageCount: number;
  readonly dkimEvaluated: string;
  readonly spfEvaluated: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly inclusionOrigin: ReportInclusionOrigin;
  readonly disposition: string | null;
}

interface ParsedPolicyObservation {
  readonly parsed: ParsedDmarcRecord;
  readonly observedAt: string;
  readonly stageSince: string | null;
  readonly absent: boolean;
}

interface StageComputation {
  readonly stage: RolloutStage;
  readonly signature: string;
}

interface MutableBlockerSource {
  readonly sourceIp: string;
  readonly sender: string | null;
  readonly messageCount: number | null;
  readonly kinds: Set<string>;
}

/**
 * Projects the real inventory, retained aggregate rows and the current DMARC
 * record into the read-only rollout surface. This function deliberately has
 * no storage or DNS side effects; policy mutation belongs to the configured
 * delegated-DNS seam, and otherwise the returned record is advisory.
 */
export function projectRollout(input: RolloutProjectionInput): RolloutAssessment {
  const policyDomain = requiredDomain(input.policyDomain);
  const inventory = normalizeInventory(input.inventory, policyDomain);
  const policy = normalizePolicyObservation(input.currentPolicy);
  const history = normalizePolicyHistory(input.policyHistory ?? [], policy);
  const now = canonicalTimestamp(input.now ?? new Date().toISOString(), "now");
  const stalledAfterDays = validStalledAfterDays(input.stalledAfterDays);
  const reportEvidenceAvailability =
    input.reportEvidenceAvailability ??
    (input.reportObservations.length === 0 ? "never-received" : "available");
  const observationWindow = projectObservationWindow(
    inventory,
    input.inventory,
    input.observationWindow,
    reportEvidenceAvailability,
  );
  const hasObservedSources = inventoryHasObservedSources(inventory, input.inventory);
  const reportRows = input.reportObservations.map(normalizeReportObservation);
  const stageComputation = projectCurrentStage(policy, history, now, stalledAfterDays);
  const stage = stageComputation.stage;
  const impacts = Object.freeze(
    (["quarantine", "reject"] as const)
      .filter(
        (target) =>
          stage.effectivePolicy !== "reject" &&
          (target === "reject" || stage.effectivePolicy !== "quarantine"),
      )
      .map((target) => projectPolicyImpact(target, reportRows, reportEvidenceAvailability)),
  );
  const remediationEvidence = normalizedRemediationEvidence(input.remediationEvidence ?? []);
  const blockedSpoofing = projectBlockedSpoofing(
    stage,
    reportRows,
    remediationEvidence,
    input.sourceEntities,
    input.inventory,
  );
  const spoofAddresses = new Set(blockedSpoofing.map(({ sourceIp }) => sourceIp));
  const sourceEntities = input.sourceEntities?.filter(
    (entity) => !entity.addresses.every(({ ip }) => spoofAddresses.has(ip)),
  );
  const nextStep = projectNextStep(
    policy.parsed,
    stage,
    policyDomain,
    policy.absent ? input.reportingAddress : undefined,
  );
  const blockers =
    nextStep?.kind === "publish-monitoring"
      ? Object.freeze([])
      : buildBlockers(
          inventory,
          hasObservedSources,
          observationWindow,
          reportRows,
          stageComputation.stage,
          stageComputation.signature,
          stalledAfterDays,
          remediationEvidence,
          sourceEntities,
          spoofAddresses,
        );
  const entityAddresses = new Set(
    sourceEntities?.flatMap(({ addresses }) => addresses.map(({ ip }) => ip)) ?? [],
  );
  const senderRemediations = projectSenderRemediations(
    blockers,
    reportRows,
    new Map(
      [...remediationEvidence].filter(
        ([ip]) => !spoofAddresses.has(ip) && !entityAddresses.has(ip),
      ),
    ),
  );
  const nextAction = nextStep ? projectNextAction(nextStep, input.delegation, blockers) : null;
  const recommendation = recommendationFor(stageComputation.stage, nextStep, blockers);
  const blockingSourceCount =
    sourceEntities === undefined ? 0 : blockerCountBySource(sourceEntities);
  const readinessState = readinessStateFor(
    stageComputation.stage,
    hasObservedSources,
    observationWindow,
    reportRows,
    blockers,
  );

  return Object.freeze({
    policyDomain,
    observedRecord: policy.absent || policy.parsed.raw.trim() === "" ? null : policy.parsed.raw,
    observationWindow,
    currentStage: stageComputation.stage,
    nextStep,
    nextAction,
    recommendation: recommendation.kind,
    recommendationDetail: recommendation.detail,
    readiness: Object.freeze({
      state: readinessState,
      suitableForEnforcement:
        readinessState === "ready" &&
        (recommendation.kind === "advance" || recommendation.kind === "complete"),
      conservative: true as const,
      hasObservedSources,
      blockingSourceCount,
      basis: readinessBasis(readinessState, blockers, blockingSourceCount),
      blockers,
    }),
    blockers,
    senderRemediations,
    blockedSpoofing,
    impacts,
    warnings: Object.freeze(policy.parsed.warnings),
  });
}

function projectBlockedSpoofing(
  stage: RolloutStage,
  rows: readonly NormalizedReportObservation[],
  evidence: ReadonlyMap<string, RolloutSenderRemediationEvidence>,
  entities: readonly SourceEntity[] | undefined,
  inventory: RolloutInventory,
): readonly RolloutBlockedSpoofing[] {
  // Quarantine still has a stricter reject step, so undecided sources must gate that advance.
  if (stage.effectivePolicy !== "reject") return Object.freeze([]);
  const bySource = new Map<string, NormalizedReportObservation[]>();
  for (const row of rows) bySource.set(row.sourceIp, [...(bySource.get(row.sourceIp) ?? []), row]);
  return Object.freeze(
    [...bySource].flatMap(([sourceIp, sourceRows]) => {
      const decision = evidence.get(sourceIp)?.decision;
      const entity = entities?.find(({ addresses }) => addresses.some(({ ip }) => ip === sourceIp));
      const knownSender =
        isInventoryInput(inventory) &&
        inventory.sources.some(
          (source) => source.sourceIp === sourceIp && source.classification === "authorised-sender",
        );
      if (
        knownSender ||
        decision === "authorized" ||
        decision === "forwarder" ||
        // An explicit rejection of the address is more specific than its named source.
        (decision !== "unauthorized" &&
          ((entity?.decision === "authorized" && !entity.weak) ||
            entity?.decision === "forwarder")) ||
        entity?.decisionConflict != null ||
        !sourceRows.every((row) => evaluatedOutcome(row.dkimEvaluated, row.spfEvaluated) === "fail")
      )
        return [];
      return [
        Object.freeze({
          sourceIp,
          messageCount: sourceRows.reduce((sum, row) => addMessages(sum, row.messageCount), 0),
          blockedMessages: sourceRows.reduce(
            (sum, row) =>
              addMessages(
                sum,
                row.disposition === "reject" || row.disposition === "quarantine"
                  ? row.messageCount
                  : 0,
              ),
            0,
          ),
        }),
      ];
    }),
  );
}

function projectSenderRemediations(
  blockers: readonly RolloutBlocker[],
  reportRows: readonly NormalizedReportObservation[],
  evidenceBySource: ReadonlyMap<string, RolloutSenderRemediationEvidence>,
): readonly RolloutSenderRemediation[] {
  const bySource = new Map<
    string,
    {
      messageCount: number;
      sender: string | null;
      blockerKinds: Set<RolloutBlocker["kind"]>;
    }
  >();
  for (const blocker of blockers) {
    if (blocker.sourceIp === null || blocker.messageCount === null) continue;
    const current = bySource.get(blocker.sourceIp) ?? {
      messageCount: 0,
      sender: blocker.sender,
      blockerKinds: new Set<RolloutBlocker["kind"]>(),
    };
    current.messageCount = Math.max(current.messageCount, blocker.messageCount);
    current.sender ??= blocker.sender;
    current.blockerKinds.add(blocker.kind);
    bySource.set(blocker.sourceIp, current);
  }
  for (const sourceIp of evidenceBySource.keys()) {
    if (bySource.has(sourceIp)) continue;
    const sourceRows = reportRows.filter((row) => row.sourceIp === sourceIp);
    bySource.set(sourceIp, {
      messageCount: sourceRows.reduce((total, row) => addMessages(total, row.messageCount), 0),
      sender: sourceRows[0]?.sender ?? null,
      blockerKinds: new Set<RolloutBlocker["kind"]>(),
    });
  }
  let activeRank = 0;
  return Object.freeze(
    [...bySource]
      .sort(
        ([leftIp, left], [rightIp, right]) =>
          Number(right.blockerKinds.size > 0) - Number(left.blockerKinds.size > 0) ||
          right.messageCount - left.messageCount ||
          leftIp.localeCompare(rightIp),
      )
      .map(([sourceIp, source]) => {
        const evidence = evidenceBySource.get(sourceIp);
        const blocking = source.blockerKinds.size > 0;
        const decision = evidence?.decision ?? "uncategorized";
        const exactRecords =
          blocking && decision !== "unauthorized"
            ? remediationRecords(sourceIp, reportRows, evidence)
            : Object.freeze([]);
        const platform =
          evidence?.platform === null || evidence?.platform === undefined
            ? null
            : Object.freeze({
                platformKey: evidence.platform.platformKey,
                platformName: evidence.platform.platformName,
                guidanceUrl: evidence.platform.guidanceUrl,
              });
        const availability =
          exactRecords.length > 0
            ? ("exact" as const)
            : platform?.guidanceUrl !== null && platform?.guidanceUrl !== undefined
              ? ("guidance-only" as const)
              : ("unavailable" as const);
        let rank: number | null = null;
        if (blocking) {
          activeRank += 1;
          rank = activeRank;
        }
        return Object.freeze({
          rank,
          blocking,
          sourceIp,
          sender: source.sender,
          messageCount: source.messageCount,
          blockerKinds: Object.freeze([...source.blockerKinds].sort()),
          decision,
          progress:
            !blocking && decision === "unauthorized"
              ? ("dismissed-illegitimate" as const)
              : !blocking && (decision === "authorized" || decision === "forwarder")
                ? ("resolved" as const)
                : decision === "authorized" || decision === "forwarder"
                  ? ("in-progress" as const)
                  : ("needs-review" as const),
          availability,
          platform,
          exactRecords,
          detail:
            availability === "exact"
              ? "Exact remediation is available from stored evidence."
              : availability === "guidance-only"
                ? "Platform guidance is available, but the exact record is not determinable from stored evidence."
                : "The exact record is unavailable from stored evidence; obtain it from the sender owner rather than guessing.",
        });
      }),
  );
}

function normalizedRemediationEvidence(
  rows: readonly RolloutSenderRemediationEvidence[],
): ReadonlyMap<string, RolloutSenderRemediationEvidence> {
  const bySource = new Map<string, RolloutSenderRemediationEvidence>();
  for (const row of rows) {
    const sourceIp = row.sourceIp.trim();
    if (sourceIp === "" || bySource.has(sourceIp)) {
      throw new Error("Rollout remediation evidence contains an invalid source.");
    }
    if (
      row.platform !== null &&
      (!nonEmpty(row.platform.platformKey) ||
        !nonEmpty(row.platform.platformName) ||
        !canonicalHttpsUrl(row.platform.guidanceUrl) ||
        !row.platform.verifiedAtRuntime ||
        (row.platform.spfInclude !== null && !safeDnsFragment(row.platform.spfInclude)) ||
        !validTimestamp(row.platform.snapshotRefreshedAt))
    ) {
      throw new Error("Rollout platform evidence is invalid.");
    }
    if (
      row.dkimRecords.some(
        (record) =>
          !safeDnsFragment(record.recordName) ||
          !nonEmpty(record.recordValue) ||
          !validTimestamp(record.observedAt),
      )
    ) {
      throw new Error("Rollout DKIM evidence is invalid.");
    }
    bySource.set(sourceIp, row);
  }
  return bySource;
}

function remediationRecords(
  sourceIp: string,
  reportRows: readonly NormalizedReportObservation[],
  evidence: RolloutSenderRemediationEvidence | undefined,
): readonly RolloutRemediationRecord[] {
  if (evidence === undefined) return Object.freeze([]);
  const sourceRows = reportRows.filter((row) => row.sourceIp === sourceIp);
  const spfFailed = sourceRows.some((row) => row.spfEvaluated === "fail");
  const dkimFailed = sourceRows.some((row) => row.dkimEvaluated === "fail");
  const records: RolloutRemediationRecord[] = [];
  if (spfFailed && evidence.platform?.spfInclude !== null && evidence.platform !== null) {
    records.push(
      Object.freeze({
        kind: "spf-include" as const,
        recordName: "@",
        recordType: "TXT" as const,
        value: `include:${evidence.platform.spfInclude}`,
        instruction: `Add include:${evidence.platform.spfInclude} to the existing SPF record; do not replace other authorised mechanisms.`,
        provenance: "versioned-platform-spf" as const,
        observedAt: evidence.platform.snapshotRefreshedAt,
      }),
    );
  }
  if (dkimFailed) {
    const recordsByName = new Map<
      string,
      RolloutSenderRemediationEvidence["dkimRecords"][number][]
    >();
    for (const record of evidence.dkimRecords) {
      const current = recordsByName.get(record.recordName) ?? [];
      current.push(record);
      recordsByName.set(record.recordName, current);
    }
    for (const [recordName, candidates] of [...recordsByName].sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const values = new Set(candidates.map(({ recordValue }) => recordValue));
      if (values.size !== 1) continue;
      const record = [...candidates].sort(
        (left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt),
      )[0];
      if (record === undefined) continue;
      records.push(
        Object.freeze({
          kind: "dkim-record" as const,
          recordName,
          recordType: "TXT" as const,
          value: record.recordValue,
          instruction: `Publish the stored DKIM TXT record at ${record.recordName}.`,
          provenance: "stored-dkim-snapshot" as const,
          observedAt: record.observedAt,
        }),
      );
    }
  }
  return Object.freeze(records);
}

function canonicalHttpsUrl(value: string | null): boolean {
  if (value === null) return true;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function safeDnsFragment(value: string): boolean {
  if (!nonEmpty(value) || /\s/u.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return false;
  }
  return true;
}

function nonEmpty(value: string): boolean {
  return value.trim() !== "";
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/** Alias named for callers that treat this feature as a readiness assessment. */
export const buildRolloutAssessment = projectRollout;

function normalizeInventory(input: RolloutInventory, policyDomain: string): SenderInventory {
  const inventory = isBuiltInventory(input) ? input : buildSenderInventory(input);
  if (requiredDomain(inventory.domain) !== policyDomain) {
    throw new Error("Rollout inventory crossed its policy-domain boundary.");
  }
  return inventory;
}

function isBuiltInventory(input: RolloutInventory): input is SenderInventory {
  return "readiness" in input && "observationDays" in input && Array.isArray(input.knownGood);
}

function normalizePolicyObservation(input: RolloutPolicyObservation): ParsedPolicyObservation {
  const observedAt = canonicalTimestamp(input.observedAt, "policy observation");
  const parsed = parsePolicyRecord(input.record);
  const stageSince =
    input.stageSince === undefined ? null : canonicalTimestamp(input.stageSince, "policy stage");
  if (stageSince !== null && Date.parse(stageSince) > Date.parse(observedAt)) {
    throw new Error("Policy stage cannot begin after its observation.");
  }
  return Object.freeze({
    parsed,
    observedAt,
    stageSince,
    absent: input.absent === true,
  });
}

function parsePolicyRecord(record: RolloutPolicyRecord): ParsedDmarcRecord {
  if (typeof record === "string") return parseDmarcRecord(record);
  return record;
}

function normalizePolicyHistory(
  history: readonly RolloutPolicyObservation[],
  current: ParsedPolicyObservation,
): readonly ParsedPolicyObservation[] {
  const observations = [...history.map(normalizePolicyObservation), current].sort(
    (left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt),
  );
  const deduplicated: ParsedPolicyObservation[] = [];
  for (const observation of observations) {
    const prior = deduplicated.at(-1);
    if (prior?.observedAt === observation.observedAt) {
      deduplicated[deduplicated.length - 1] = observation;
    } else {
      deduplicated.push(observation);
    }
  }
  return Object.freeze(deduplicated);
}

function projectObservationWindow(
  inventory: SenderInventory,
  original: RolloutInventory,
  explicit: RolloutProjectionInput["observationWindow"],
  evidenceAvailability: RolloutObservationWindow["evidenceAvailability"],
): RolloutObservationWindow {
  const sourceWindow = explicit ?? (isInventoryInput(original) ? original : null);
  let observedSince: string | null = null;
  let observedUntil: string | null = null;
  if (sourceWindow !== null) {
    observedSince = canonicalTimestamp(sourceWindow.observedSince, "observation window start");
    observedUntil = canonicalTimestamp(sourceWindow.observedUntil, "observation window end");
    if (Date.parse(observedUntil) < Date.parse(observedSince)) {
      throw new Error("Observation window ends before it starts.");
    }
  }
  const observedDays = inventory.observationDays;
  const adequate = observedDays >= ENFORCEMENT_OBSERVATION_DAYS;
  return Object.freeze({
    evidenceAvailability,
    observedSince,
    observedUntil,
    observedDays,
    minimumDays: ENFORCEMENT_OBSERVATION_DAYS,
    adequate,
    detail: adequate
      ? `${String(observedDays)} days of aggregate-report observation are available; the minimum window is ${String(ENFORCEMENT_OBSERVATION_DAYS)} days. This is evidence, not a census, so senders that run less often may still be absent.`
      : `${String(observedDays)} days of aggregate-report observation are available; the ${String(ENFORCEMENT_OBSERVATION_DAYS)}-day minimum window has not been met, so readiness cannot be established.`,
  });
}

function isInventoryInput(input: RolloutInventory): input is SenderInventoryInput {
  return !isBuiltInventory(input);
}

function inventoryHasObservedSources(
  inventory: SenderInventory,
  original: RolloutInventory,
): boolean {
  if (isInventoryInput(original)) return original.sources.length > 0;
  return (
    inventory.readiness.suitableForEnforcement ||
    inventory.knownGood.length > 0 ||
    inventory.unidentified.length > 0 ||
    inventory.unauthenticated.length > 0 ||
    inventory.lowFrequencyRisk.length > 0
  );
}

function normalizeReportObservation(input: RolloutReportObservation): NormalizedReportObservation {
  const sourceIp = input.sourceIp.trim();
  if (sourceIp === "") throw new Error("Rollout report source IP is required.");
  const rawCount = input.messageCount ?? input.count;
  if (rawCount === undefined || !Number.isSafeInteger(rawCount) || rawCount < 0) {
    throw new Error("Rollout report message count is invalid.");
  }
  const periodStart = epochSeconds(input.periodStart, "report period start");
  const periodEnd = epochSeconds(input.periodEnd, "report period end");
  if (periodEnd < periodStart) {
    throw new Error("Rollout report period ends before it starts.");
  }
  const senderValue = input.sender?.trim();
  const providerValue = input.providerName?.trim();
  const sender =
    senderValue !== undefined && senderValue !== ""
      ? senderValue
      : providerValue !== undefined && providerValue !== ""
        ? providerValue
        : sourceIp;
  return Object.freeze({
    sourceIp,
    sender,
    messageCount: rawCount,
    dkimEvaluated: input.dkimEvaluated.trim().toLowerCase(),
    spfEvaluated: input.spfEvaluated.trim().toLowerCase(),
    periodStart,
    periodEnd,
    inclusionOrigin: input.inclusionOrigin ?? "unassessed",
    disposition: input.disposition?.trim().toLowerCase() ?? null,
  });
}

function projectPolicyImpact(
  targetPolicy: "quarantine" | "reject",
  rows: readonly NormalizedReportObservation[],
  evidenceAvailability: RolloutPolicyImpact["evidenceAvailability"],
): RolloutPolicyImpact {
  const reportInclusionMessageCounts = reportInclusionCounts(rows);
  if (rows.length === 0) {
    return Object.freeze({
      targetPolicy,
      evidenceAvailability,
      evidenceState: "unavailable" as const,
      observedMessages: 0,
      evaluatedMessages: 0,
      failedMessages: 0,
      unknownMessages: 0,
      reportInclusionMessageCounts,
      operatorIncludedNotAuthentic:
        "Operator-included reports are review decisions, not authentic receipt verdicts.",
      affectedMessages: null,
      affectedSenders: Object.freeze([]),
      detail:
        "No real aggregate-report rows were available for this policy step; impact is unavailable, not zero.",
    });
  }

  let observedMessages = 0;
  let evaluatedMessages = 0;
  let failedMessages = 0;
  let unknownMessages = 0;
  const bySender = new Map<
    string,
    {
      sourceIp: string;
      sender: string;
      messageCount: number;
      reasons: Set<string>;
    }
  >();

  for (const row of rows) {
    observedMessages = addMessages(observedMessages, row.messageCount);
    const outcome = evaluatedOutcome(row.dkimEvaluated, row.spfEvaluated);
    if (outcome === "unknown") {
      unknownMessages = addMessages(unknownMessages, row.messageCount);
      continue;
    }
    evaluatedMessages = addMessages(evaluatedMessages, row.messageCount);
    if (outcome !== "fail") continue;
    failedMessages = addMessages(failedMessages, row.messageCount);
    const key = `${row.sourceIp}\u0000${row.sender}`;
    const current = bySender.get(key) ?? {
      sourceIp: row.sourceIp,
      sender: row.sender,
      messageCount: 0,
      reasons: new Set<string>(),
    };
    current.messageCount = addMessages(current.messageCount, row.messageCount);
    current.reasons.add(failureReason(row.dkimEvaluated, row.spfEvaluated));
    bySender.set(key, current);
  }

  const affectedSenders: RolloutImpactSender[] = [...bySender.values()]
    .sort(
      (left, right) =>
        right.messageCount - left.messageCount ||
        left.sourceIp.localeCompare(right.sourceIp) ||
        left.sender.localeCompare(right.sender),
    )
    .map((sender) =>
      Object.freeze({
        sourceIp: sender.sourceIp,
        sender: sender.sender,
        messageCount: sender.messageCount,
        reason: [...sender.reasons].sort().join(" "),
      }),
    );
  const senderText =
    affectedSenders.length === 0
      ? "No observed sender would be affected."
      : `${String(affectedSenders.length)} observed sender${affectedSenders.length === 1 ? "" : "s"} would be affected.`;
  return Object.freeze({
    targetPolicy,
    evidenceAvailability,
    evidenceState: "available" as const,
    observedMessages,
    evaluatedMessages,
    failedMessages,
    unknownMessages,
    reportInclusionMessageCounts,
    operatorIncludedNotAuthentic:
      "Operator-included reports are review decisions, not authentic receipt verdicts.",
    affectedMessages: failedMessages,
    affectedSenders: Object.freeze(affectedSenders),
    detail:
      `Based on ${String(rows.length)} real aggregate-report row${rows.length === 1 ? "" : "s"}, p=${targetPolicy} would apply to ${String(failedMessages)} message${failedMessages === 1 ? "" : "s"} whose DMARC evaluation failed. ${senderText} ${unknownMessages > 0 ? `${String(unknownMessages)} messages had an unknown evaluation and were excluded from the impact count.` : ""}`.trim(),
  });
}

function reportInclusionCounts(
  rows: readonly NormalizedReportObservation[],
): ReportInclusionMessageCounts {
  const counts = {
    authenticallyIncluded: 0,
    operatorIncluded: 0,
    unassessed: 0,
  };
  for (const row of rows) {
    if (row.inclusionOrigin === "authentically-included") {
      counts.authenticallyIncluded = addMessages(counts.authenticallyIncluded, row.messageCount);
    } else if (row.inclusionOrigin === "operator-included") {
      counts.operatorIncluded = addMessages(counts.operatorIncluded, row.messageCount);
    } else {
      counts.unassessed = addMessages(counts.unassessed, row.messageCount);
    }
  }
  return Object.freeze(counts);
}

function evaluatedOutcome(
  dkimEvaluated: string,
  spfEvaluated: string,
): "pass" | "fail" | "unknown" {
  if (dkimEvaluated === "pass" || spfEvaluated === "pass") return "pass";
  if (dkimEvaluated === "fail" && spfEvaluated === "fail") return "fail";
  return "unknown";
}

function failureReason(dkimEvaluated: string, spfEvaluated: string): string {
  return `DMARC failed because DKIM was ${dkimEvaluated || "unknown"} and SPF was ${spfEvaluated || "unknown"}.`;
}

function projectCurrentStage(
  current: ParsedPolicyObservation,
  history: readonly ParsedPolicyObservation[],
  now: string,
  stalledAfterDays: number,
): StageComputation {
  const stageInfo = observedStageInfo(current);
  const signature = stageSignature(stageInfo);
  let enteredAt = current.stageSince;
  if (enteredAt === null) {
    enteredAt = current.observedAt;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const candidate = history[index];
      if (candidate === undefined) continue;
      if (stageSignature(observedStageInfo(candidate)) !== signature) break;
      enteredAt = candidate.observedAt;
    }
  }
  const daysInStage = daysBetween(enteredAt, now);
  const isStalled =
    stageInfo.kind !== "unavailable" &&
    daysInStage !== null &&
    daysInStage >= stalledAfterDays &&
    hasNextStep(stageInfo);
  return {
    signature,
    stage: Object.freeze({
      ...stageInfo,
      observedAt: current.observedAt,
      enteredAt,
      daysInStage,
      isStalled,
    }),
  };
}

function observedStageInfo(observation: ParsedPolicyObservation): ReturnType<typeof stageInfoFor> {
  return observation.absent
    ? {
        kind: "unpublished",
        label: "No DMARC policy published",
        policy: null,
        effectivePolicy: null,
        mechanism: "none",
        pct: null,
        testing: null,
      }
    : stageInfoFor(observation.parsed);
}

function stageInfoFor(
  parsed: ParsedDmarcRecord,
): Omit<RolloutStage, "observedAt" | "enteredAt" | "daysInStage" | "isStalled"> {
  const tags = parsed.tags;
  const policy = parsed.effectivePolicy;
  const mechanism: RolloutStageMechanism =
    tags.pct !== null ? "legacy-pct" : tags.t !== null ? "current-t" : "none";
  if (!parsed.valid || policy === null) {
    return {
      kind: "unavailable",
      label: "Policy unavailable",
      policy,
      effectivePolicy: null,
      mechanism,
      pct: tags.pct,
      testing: tags.t,
    };
  }
  if (policy !== "none" && tags.pct !== null && tags.pct < 100) {
    return {
      kind: "legacy-sampling",
      label: `Legacy percentage sampling (${String(tags.pct)}%)`,
      policy,
      effectivePolicy: null,
      mechanism,
      pct: tags.pct,
      testing: tags.t,
    };
  }
  if (policy !== "none" && tags.t === "y") {
    return {
      kind: "testing",
      label: `Testing p=${policy}`,
      policy,
      effectivePolicy: loweredPolicy(policy),
      mechanism,
      pct: tags.pct,
      testing: tags.t,
    };
  }
  if (policy === "none") {
    return {
      kind: "monitoring",
      label: "Monitoring (p=none)",
      policy,
      effectivePolicy: "none",
      mechanism,
      pct: tags.pct,
      testing: tags.t,
    };
  }
  return {
    kind: policy,
    label: `Enforcing p=${policy}`,
    policy,
    effectivePolicy: policy,
    mechanism,
    pct: tags.pct,
    testing: tags.t,
  };
}

function stageSignature(stage: Pick<RolloutStage, "kind" | "policy" | "pct" | "testing">): string {
  return [stage.kind, stage.policy ?? "none", stage.pct ?? "none", stage.testing ?? "none"].join(
    ":",
  );
}

function hasNextStep(stage: Pick<RolloutStage, "kind" | "policy">): boolean {
  return stage.kind !== "unavailable" && stage.kind !== "reject";
}

function projectNextStep(
  parsed: ParsedDmarcRecord,
  stage: RolloutStage,
  policyDomain: string,
  reportingAddress?: string,
): RolloutPolicyStep | null {
  if (stage.kind === "unpublished" && reportingAddress !== undefined) {
    return Object.freeze({
      kind: "publish-monitoring",
      fromPolicy: null,
      targetPolicy: "none",
      targetTesting: "n",
      recordName: `_dmarc.${policyDomain}`,
      recordValue: `v=DMARC1; p=none; rua=mailto:${reportingAddress}`,
      reason:
        "Start collecting aggregate reports by publishing a monitoring policy; this does not enable enforcement.",
      prerequisites: Object.freeze([
        "Publish exactly one DMARC record and verify report delivery before considering enforcement.",
      ]),
    });
  }
  if (!parsed.valid || stage.kind === "unavailable") return null;
  const policy = parsed.effectivePolicy ?? "none";
  let kind: RolloutPolicyStep["kind"];
  let targetPolicy: DmarcPolicy;
  let reason: string;
  if (stage.kind === "legacy-sampling") {
    kind = "replace-legacy-sampling";
    targetPolicy = policy;
    reason =
      "RFC 9989 removed per-message percentage sampling. Replace legacy pct with binary t=n only after the readiness evidence is complete.";
  } else if (stage.kind === "testing") {
    kind = "exit-testing";
    targetPolicy = policy;
    reason =
      "The current t=y tag is a binary test signal, not a percentage ramp. Set t=n only after the readiness evidence is complete.";
  } else if (policy === "none") {
    kind = "advance-policy";
    targetPolicy = "quarantine";
    reason =
      "Advance from monitoring to quarantine only after every observed sender is identified and authenticated and the observation window is adequate.";
  } else if (policy === "quarantine") {
    kind = "advance-policy";
    targetPolicy = "reject";
    reason =
      "Advance from quarantine to reject only after the concrete quarantine impact has been reviewed and no inventory blockers remain.";
  } else {
    return null;
  }
  const recordName = `_dmarc.${policyDomain}`;
  const recordValue = targetRecord(parsed, targetPolicy, "n");
  const prerequisites = Object.freeze([
    `Maintain at least ${String(ENFORCEMENT_OBSERVATION_DAYS)} days of real aggregate-report observation.`,
    "Resolve every identified blocker and review each affected sender before applying the change.",
    ...(kind === "replace-legacy-sampling"
      ? ["Remove legacy pct; the current protocol has no gradual percentage ramp."]
      : []),
    ...(kind === "exit-testing"
      ? ["Change t=y to t=n; t=y does not provide percentage coverage."]
      : []),
  ]);
  return Object.freeze({
    kind,
    fromPolicy: parsed.effectivePolicy,
    targetPolicy,
    targetTesting: "n",
    recordName,
    recordValue,
    reason,
    prerequisites,
  });
}

function targetRecord(
  parsed: ParsedDmarcRecord,
  targetPolicy: DmarcPolicy,
  targetTesting: "n",
): string {
  const entries: { name: string; value: string; raw?: string }[] = parsed.orderedTags
    .filter((entry) => !["pct", "t", "rf", "ri"].includes(entry.name))
    .map((entry) => (entry.name === "p" ? { name: "p", value: targetPolicy } : entry));
  if (!entries.some((entry) => entry.name === "p")) {
    entries.push({ name: "p", value: targetPolicy });
  }
  entries.push({ name: "t", value: targetTesting });
  return [
    "v=DMARC1",
    ...entries
      .filter((entry) => entry.name !== "v")
      .map((entry) => entry.raw ?? `${entry.name}=${entry.value}`),
  ].join("; ");
}

function projectNextAction(
  step: RolloutPolicyStep,
  delegation: RolloutDelegation | undefined,
  blockers: readonly RolloutBlocker[],
): RolloutNextAction {
  const blockedBy = Object.freeze(blockers.map((blocker) => blocker.id));
  const delegatedName = delegation?.recordName?.trim();
  const common = {
    recordName:
      delegation?.configured && delegatedName !== undefined && delegatedName !== ""
        ? delegatedName.toLowerCase()
        : step.recordName,
    recordType: "TXT" as const,
    recordValue: step.recordValue,
    targetPolicy: step.targetPolicy,
    blocked: blockers.length > 0,
    blockedBy,
  };
  return delegation?.configured
    ? Object.freeze({
        kind: "apply-delegated-policy" as const,
        mode: "delegated" as const,
        ...common,
      })
    : Object.freeze({
        kind: "publish-dns-record" as const,
        mode: "dns" as const,
        ...common,
      });
}

function buildBlockers(
  inventory: SenderInventory,
  hasObservedSources: boolean,
  observationWindow: RolloutObservationWindow,
  reportRows: readonly NormalizedReportObservation[],
  stage: RolloutStage,
  stageSignatureValue: string,
  stalledAfterDays: number,
  remediationEvidence: ReadonlyMap<string, RolloutSenderRemediationEvidence>,
  sourceEntities: readonly SourceEntity[] | undefined,
  spoofAddresses: ReadonlySet<string>,
): readonly RolloutBlocker[] {
  const blockers: RolloutBlocker[] = [];
  const bySource = new Map<string, MutableBlockerSource>();
  const senderBySource = new Map<string, string>();
  for (const row of reportRows) {
    if (!senderBySource.has(row.sourceIp)) {
      senderBySource.set(row.sourceIp, row.sender);
    }
  }
  const sourceFor = (source: SenderInventorySource): MutableBlockerSource => {
    const existing = bySource.get(source.sourceIp);
    if (existing !== undefined) return existing;
    const created: MutableBlockerSource = {
      sourceIp: source.sourceIp,
      sender: senderBySource.get(source.sourceIp) ?? null,
      messageCount: source.messageCount,
      kinds: new Set<string>(),
    };
    bySource.set(source.sourceIp, created);
    return created;
  };
  const addSourceKind = (
    source: SenderInventorySource,
    kind: "unidentified-sender" | "unauthenticated-sender" | "low-frequency-sender",
  ): void => {
    if (
      spoofAddresses.has(source.sourceIp) ||
      remediationEvidence.get(source.sourceIp)?.decision === "unauthorized"
    ) {
      return;
    }
    sourceFor(source).kinds.add(kind);
  };
  if (sourceEntities === undefined) {
    for (const source of inventory.unidentified) {
      addSourceKind(source, "unidentified-sender");
    }
    for (const source of inventory.unauthenticated) {
      addSourceKind(source, "unauthenticated-sender");
    }
    for (const source of inventory.lowFrequencyRisk) {
      addSourceKind(source, "low-frequency-sender");
    }
  } else {
    addSourceEntityBlockers(blockers, sourceEntities, inventory, spoofAddresses);
  }

  if (!hasObservedSources) {
    blockers.push(
      blocker(
        "empty-inventory",
        "critical",
        null,
        null,
        null,
        "No sending sources were observed in the retained inventory.",
        "Wait for real aggregate reports before assessing enforcement; an empty inventory is not evidence of safe delivery.",
      ),
    );
  }
  if (!observationWindow.adequate) {
    blockers.push(
      blocker(
        "observation-window",
        "critical",
        null,
        null,
        null,
        `Only ${String(observationWindow.observedDays)} days are observed; the minimum is ${String(observationWindow.minimumDays)} days.`,
        `Continue collecting real aggregate reports until at least ${String(observationWindow.minimumDays)} days are available, then re-check infrequent senders.`,
      ),
    );
  }

  for (const source of bySource.values()) {
    const sender = source.sender;
    for (const kind of source.kinds) {
      if (kind === "unidentified-sender") {
        blockers.push(
          blocker(
            `unidentified-sender:${source.sourceIp}`,
            "critical",
            source.sourceIp,
            sender,
            source.messageCount,
            `Sender ${source.sourceIp} is not identified in the inventory.`,
            `Identify the owner of ${source.sourceIp}, confirm it is legitimate, then authenticate it or remove it before advancing.`,
          ),
        );
      } else if (kind === "unauthenticated-sender") {
        blockers.push(
          blocker(
            `unauthenticated-sender:${source.sourceIp}`,
            "critical",
            source.sourceIp,
            sender,
            source.messageCount,
            `Sender ${source.sourceIp} has no authenticated passing result in the inventory.`,
            `Repair DKIM and/or SPF alignment for ${source.sourceIp}; publish the exact mechanism record supplied by its owner, or remove the sender if it is not legitimate.`,
          ),
        );
      } else {
        blockers.push(
          blocker(
            `low-frequency-sender:${source.sourceIp}`,
            "warn",
            source.sourceIp,
            sender,
            source.messageCount,
            `Sender ${source.sourceIp} appears only at low frequency in the observation window.`,
            `Keep observing ${source.sourceIp} beyond the current window and confirm any monthly, quarterly or annual sending path before advancing.`,
          ),
        );
      }
    }
  }

  const unresolvedInventorySources = new Set(
    [...inventory.unidentified, ...inventory.unauthenticated, ...inventory.lowFrequencyRisk]
      .filter(
        (source) =>
          !spoofAddresses.has(source.sourceIp) &&
          remediationEvidence.get(source.sourceIp)?.decision !== "unauthorized",
      )
      .map((source) => source.sourceIp),
  );
  if (
    sourceEntities === undefined &&
    !inventory.readiness.suitableForEnforcement &&
    blockers.length === 0 &&
    unresolvedInventorySources.size > 0
  ) {
    blockers.push(
      blocker(
        "inventory-incomplete",
        "critical",
        null,
        null,
        null,
        inventory.readiness.basis,
        "Complete the tenant-scoped sender inventory before treating the domain as ready for enforcement.",
      ),
    );
  }

  if (reportRows.length === 0) {
    blockers.push(
      blocker(
        "report-evidence-unavailable",
        "critical",
        null,
        null,
        null,
        "No real report rows were supplied for policy-impact modelling.",
        "Retain and inspect real aggregate-report rows before applying a stricter policy.",
      ),
    );
  } else if (
    reportRows.some((row) => evaluatedOutcome(row.dkimEvaluated, row.spfEvaluated) === "unknown")
  ) {
    blockers.push(
      blocker(
        "unevaluated-report-data",
        "warn",
        null,
        null,
        null,
        "Some real report messages have an unknown evaluated result and are excluded from the impact numerator and denominator.",
        "Investigate the report coverage and authentication data; do not treat unknown messages as passes.",
      ),
    );
  }

  if (stage.kind === "unavailable" || stage.kind === "unpublished") {
    blockers.push(
      blocker(
        "invalid-policy",
        "critical",
        null,
        null,
        null,
        "The current DMARC policy record is invalid or has no usable policy.",
        "Publish exactly one valid DMARC record, then re-run the rollout assessment.",
      ),
    );
  }

  if (stage.isStalled) {
    blockers.push(
      blocker(
        `stalled-stage:${stageSignatureValue}`,
        "warn",
        null,
        null,
        null,
        `The ${stage.label} stage has persisted for ${String(stage.daysInStage ?? stalledAfterDays)} days, which meets the ${String(stalledAfterDays)}-day stalled-stage threshold.`,
        "Review the blockers and concrete impact, then either complete the prerequisites or record why the rollout is intentionally paused.",
      ),
    );
  }
  return Object.freeze(blockers);
}

function blocker(
  id: string,
  severity: RolloutBlocker["severity"],
  sourceIp: string | null,
  sender: string | null,
  messageCount: number | null,
  detail: string,
  remediation: string,
  options: {
    readonly sourceEntityKey?: string;
    readonly sourceEntityName?: string;
    readonly remediationHref?: string;
  } = {},
): RolloutBlocker {
  const kind = id.split(":", 1)[0] as RolloutBlocker["kind"];
  return Object.freeze({
    id,
    kind,
    severity,
    sourceIp,
    sender,
    messageCount,
    sourceEntityKey: options.sourceEntityKey ?? null,
    sourceEntityName: options.sourceEntityName ?? null,
    detail,
    remediation,
    remediationHref: options.remediationHref ?? remediationHrefFor(kind, sourceIp),
  });
}

function addSourceEntityBlockers(
  blockers: RolloutBlocker[],
  entities: readonly SourceEntity[],
  inventory: SenderInventory,
  spoofAddresses: ReadonlySet<string>,
): void {
  const expectedDecisionBlockers = blockerCountBySource(entities);
  let decisionBlockers = 0;
  const lowFrequency = new Set(inventory.lowFrequencyRisk.map(({ sourceIp }) => sourceIp));
  const nonpassing = new Set(
    inventory.unauthenticated
      .filter((source) => source.messageCount > 0)
      .map((source) => source.sourceIp),
  );
  const coveredAddresses = new Set<string>();
  for (const entity of entities) {
    const fullyPassing =
      entity.messageCount > 0 && !entity.addresses.some(({ ip }) => nonpassing.has(ip));
    for (const address of entity.addresses) coveredAddresses.add(address.ip);
    const options = {
      sourceEntityKey: entity.key,
      sourceEntityName: entity.name,
      remediationHref: "/sources",
    } as const;
    if (entity.decision !== "authorized" && entity.decision !== "forwarder") {
      decisionBlockers += 1;
      blockers.push(
        blocker(
          `source-entity-decision:${entity.key}`,
          fullyPassing ? "warn" : "critical",
          null,
          entity.name,
          entity.messageCount,
          `${entity.name} has no authorized or forwarder decision.`,
          `Review ${entity.name} as one source entity and record whether it is authorized, unauthorized, a forwarder or suspicious.`,
          options,
        ),
      );
      continue;
    }
    if (!fullyPassing) {
      blockers.push(
        blocker(
          `source-entity-authentication:${entity.key}`,
          "critical",
          null,
          entity.name,
          entity.messageCount,
          `${entity.name} is authorized but observed authentication is not fully passing.`,
          `Review the failing addresses under ${entity.name}, then repair DKIM or SPF alignment using values supplied by the sender owner.`,
          options,
        ),
      );
      continue;
    }
    if (entity.addresses.some(({ ip }) => lowFrequency.has(ip))) {
      blockers.push(
        blocker(
          `source-entity-low-frequency:${entity.key}`,
          "warn",
          null,
          entity.name,
          entity.messageCount,
          `${entity.name} includes an address seen only at low frequency.`,
          `Keep observing ${entity.name} and verify its infrequent sending paths before advancing.`,
          options,
        ),
      );
    }
  }
  if (decisionBlockers !== expectedDecisionBlockers) {
    throw new Error("Named-source blocker projection diverged from blockerCountBySource.");
  }
  const inventoryAddresses = new Set(
    [
      ...inventory.knownGood,
      ...inventory.unidentified,
      ...inventory.unauthenticated,
      ...inventory.lowFrequencyRisk,
    ].map(({ sourceIp }) => sourceIp),
  );
  if (
    [...inventoryAddresses].some(
      (sourceIp) => !coveredAddresses.has(sourceIp) && !spoofAddresses.has(sourceIp),
    )
  ) {
    blockers.push(
      blocker(
        "inventory-incomplete:source-entity-coverage",
        "critical",
        null,
        null,
        null,
        "The domain inventory contains an address that is not represented by the named-source model.",
        "Refresh source attribution and resolve every address into a named source entity before assessing enforcement.",
        { remediationHref: "/sources" },
      ),
    );
  }
}

function remediationHrefFor(kind: RolloutBlocker["kind"], sourceIp: string | null): string {
  if (
    kind === "unidentified-sender" ||
    kind === "unauthenticated-sender" ||
    kind === "low-frequency-sender"
  ) {
    return sourceIp === null
      ? "/sources"
      : `/sources/${encodeURIComponent(sourceIp)}#platform-remediation`;
  }
  if (
    kind === "empty-inventory" ||
    kind === "observation-window" ||
    kind === "report-evidence-unavailable" ||
    kind === "unevaluated-report-data"
  ) {
    return "/reports";
  }
  if (kind === "invalid-policy") return "/domains";
  if (kind === "inventory-incomplete") return "/sources";
  return "/rollout";
}

function readinessStateFor(
  stage: RolloutStage,
  hasObservedSources: boolean,
  observationWindow: RolloutObservationWindow,
  reportRows: readonly NormalizedReportObservation[],
  blockers: readonly RolloutBlocker[],
): RolloutReadinessState {
  if (stage.kind === "reject") return "maintain-and-verify";
  if (
    stage.kind === "unavailable" ||
    stage.kind === "unpublished" ||
    !hasObservedSources ||
    !observationWindow.adequate ||
    reportRows.length === 0
  ) {
    return "cannot-evaluate";
  }
  return blockers.length === 0 ? "ready" : "not-ready";
}

type RolloutReadinessState = "ready" | "not-ready" | "cannot-evaluate" | "maintain-and-verify";

function readinessBasis(
  state: RolloutReadinessState,
  blockers: readonly RolloutBlocker[],
  blockingSourceCount: number,
): string {
  if (state === "cannot-evaluate") {
    return "Enforcement readiness cannot be evaluated until the required report evidence, observation window and policy record are available.";
  }
  if (state === "maintain-and-verify") {
    return blockers.length === 0
      ? "Active p=reject is already at the enforcement target; maintain source decisions and verify new report evidence."
      : `Active p=reject is already at the enforcement target; maintain and verify ${String(blockers.length)} open blocker${blockers.length === 1 ? "" : "s"}.`;
  }
  if (state === "not-ready") {
    return `${String(blockingSourceCount)} named source ${blockingSourceCount === 1 ? "requires" : "entities require"} a decision; ${String(blockers.length)} total blocker${blockers.length === 1 ? "" : "s"} remain.`;
  }
  return "The minimum observation window is available, observed authentication passes, every named source is authorized or a forwarder, and no blocker is open.";
}

function recommendationFor(
  stage: RolloutStage,
  nextStep: RolloutPolicyStep | null,
  blockers: readonly RolloutBlocker[],
): { kind: RolloutAssessment["recommendation"]; detail: string } {
  if (nextStep?.kind === "publish-monitoring") {
    return {
      kind: "advance",
      detail:
        "Publish p=none with the configured platform rua to start monitoring. Enforcement readiness has not yet been established.",
    };
  }
  if (stage.kind === "unavailable" || stage.kind === "unpublished") {
    return {
      kind: "unavailable",
      detail:
        "No conservative rollout recommendation is available until the current policy record is valid.",
    };
  }
  if (stage.kind === "reject") {
    return {
      kind: blockers.length === 0 ? "complete" : "hold",
      detail:
        blockers.length === 0
          ? "Maintain and verify active p=reject enforcement as source decisions and report evidence change."
          : `Maintain and verify active p=reject enforcement while resolving ${String(blockers.length)} open blocker${blockers.length === 1 ? "" : "s"}; no stricter policy step remains.`,
    };
  }
  if (blockers.length > 0 && nextStep === null) {
    return {
      kind: "hold",
      detail: `Hold at ${stage.label}. The current stage has no stricter step, but ${String(blockers.length)} blocker${blockers.length === 1 ? "" : "s"} still require review before calling the rollout safe.`,
    };
  }
  if (nextStep === null) {
    return {
      kind: "complete",
      detail:
        "The domain is already at active p=reject enforcement; no stricter rollout step remains.",
    };
  }
  if (blockers.length > 0) {
    return {
      kind: "hold",
      detail: `Hold at ${stage.label}. The recommendation is conservative: resolve ${String(blockers.length)} blocker${blockers.length === 1 ? "" : "s"} and review the concrete sender impact before applying ${nextStep.recordName}.`,
    };
  }
  return {
    kind: "advance",
    detail: `Advance to p=${nextStep.targetPolicy} only after reviewing the concrete affected senders. The recommendation errs conservative because a wrong yes can lose legitimate mail.`,
  };
}

function loweredPolicy(policy: DmarcPolicy): DmarcPolicy {
  return policy === "reject" ? "quarantine" : policy === "quarantine" ? "none" : "none";
}

function validStalledAfterDays(value: number | undefined): number {
  if (value === undefined) return DEFAULT_STALLED_STAGE_DAYS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 3650) {
    throw new Error("stalledAfterDays must be an integer from 1 through 3650.");
  }
  return value;
}

function requiredDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized === "") throw new Error("Rollout policy domain is required.");
  return normalized;
}

function canonicalTimestamp(value: string, name: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${name} timestamp.`);
  return new Date(parsed).toISOString();
}

function epochSeconds(value: number | string, name: string): number {
  const parsed =
    typeof value === "number"
      ? value > 100_000_000_000
        ? Math.floor(value / 1_000)
        : value
      : Math.floor(Date.parse(value) / 1_000);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}.`);
  }
  return parsed;
}

function daysBetween(start: string | null, end: string): number | null {
  if (start === null) return null;
  const difference = Date.parse(end) - Date.parse(start);
  if (difference < 0) return null;
  return Math.floor(difference / 86_400_000);
}
