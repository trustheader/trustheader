import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { InboundSignal } from "../../features/inbound/read-model";
import { parseDomain } from "../../shared/domain";
import type {
  AlertEvaluationSignal,
  AlertRuleEvaluation,
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from "../evaluation";

const INBOUND_ALERT_BATCH_LIMIT = 50;
/**
 * A message that has not alerted yet is still read behind a full batch of newer ones for this long.
 * It bounds how far back a busy tenant catches up.
 */
const INBOUND_ALERT_CATCH_UP_MS = 7 * 86_400_000;
/**
 * A surge is news for a day. Its signal outlives the 24-hour repeat window of its event key, so an
 * older one would alert again every day.
 */
const FIRST_CONTACT_SURGE_MAX_AGE_MS = 86_400_000;

export const INBOUND_SPOOF_RULE_TYPE = "inbound-spoof-observed" as const;
export const CORRESPONDENT_POSTURE_RULE_TYPE = "correspondent-posture-regression" as const;
export const LOOKALIKE_CORRESPONDENT_RULE_TYPE = "lookalike-correspondent-observed" as const;
export const FIRST_CONTACT_SURGE_RULE_TYPE = "first-contact-surge" as const;

export const INBOUND_SPOOF_EVENT_TYPE = "inbound-spoof-observed" as const;
export const CORRESPONDENT_POSTURE_EVENT_TYPE = "correspondent-posture-regression" as const;
export const LOOKALIKE_CORRESPONDENT_EVENT_TYPE = "lookalike-correspondent-observed" as const;
export const FIRST_CONTACT_SURGE_EVENT_TYPE = "first-contact-surge" as const;

type InboundSignalKind = Extract<
  InboundSignal["kind"],
  "self-spoof" | "lookalike" | "first-contact-surge" | "reply-to-mismatch"
>;

export interface InboundAlertSignalObservation {
  readonly signalId: string;
  readonly kind: InboundSignalKind;
  readonly subjectCorrespondentDomain: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly observedAt: string;
}

export interface InboundAlertPostureObservation {
  readonly correspondentDomain: string;
  readonly assessedAt: string;
  readonly dmarcRecordValidity: "valid" | "absent" | "malformed" | "unavailable";
  readonly dmarcPolicyStrength: "none" | "quarantine" | "reject" | "unavailable";
  readonly mtaStsState: "enforced" | "testing" | "none" | "absent" | "malformed" | "unavailable";
  readonly score: number | null;
  readonly previousScore: number | null;
  readonly regressionDetected: boolean;
}

/** Leaves out the messages or posture regressions that one rule has already alerted on. */
export interface InboundAlertOnce {
  readonly ruleId: number;
  readonly eventType: string;
  readonly now: Date;
}

export interface InboundAlertObservationProvider {
  latestSignal(
    tenantId: string,
    correspondentDomain: string | null,
    kind: InboundSignalKind,
  ): Promise<InboundAlertSignalObservation | null>;
  listSignals?(
    tenantId: string,
    correspondentDomain: string | null,
    kind: InboundSignalKind,
    once?: InboundAlertOnce,
  ): Promise<readonly InboundAlertSignalObservation[]>;
  loadPosture(
    tenantId: string,
    correspondentDomain: string | null,
  ): Promise<InboundAlertPostureObservation | null>;
  listRegressedPostures?(
    tenantId: string,
    correspondentDomain: string | null,
    once?: InboundAlertOnce,
  ): Promise<readonly InboundAlertPostureObservation[]>;
}

/**
 * Reads only the bounded metadata already admitted by the inbound seams. Event
 * identity is retained in the signal id or posture assessment timestamp and is
 * used by the evaluator as the durable dedupe key.
 */
export function createD1InboundAlertObservationProvider(
  database: TenantDatabase,
): InboundAlertObservationProvider {
  return {
    async latestSignal(tenantId, correspondentDomain, kind) {
      const domain = correspondentDomain === null ? null : normalizedDomain(correspondentDomain);
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        domain === null
          ? `/* inbound-alert:signal-tenant */
         SELECT tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at
           FROM inbound_signal
          WHERE tenant_id = ? AND kind = ?
          ORDER BY observed_at DESC, signal_id DESC
          LIMIT 1`
          : `/* inbound-alert:signal-domain */
         SELECT tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at
           FROM inbound_signal
          WHERE tenant_id = ?
            AND subject_correspondent_domain = ?
            AND kind = ?
          ORDER BY observed_at DESC, signal_id DESC
          LIMIT 1`,
        domain === null ? [kind] : [domain, kind],
      ).first()) as InboundSignalRow | null;
      return row === null ? null : signalFromRow(row, tenantId, domain, kind);
    },
    async listSignals(tenantId, correspondentDomain, kind, once) {
      const domain = correspondentDomain === null ? null : normalizedDomain(correspondentDomain);
      if (once !== undefined) {
        // One statement for each scope, so that each seeks its own index. The latest batch and the
        // catch-up window are read apart, each in index order and each with its own limit. The
        // window is limited after the alerted ones are left out, so that none hides behind them.
        const scope = domain === null ? "" : "AND subject_correspondent_domain = ?6";
        // The alert history is kept for longer than any signal, so it is the guard against a repeat.
        // Its event key is the one built by eventKey() below.
        const notRaised = (signal: "signal" | "latest") => `NOT EXISTS (
              SELECT 1 FROM alert_event AS raised
               WHERE raised.tenant_id = ?1
                 AND raised.event_key =
                     ?4 || ':' || ${signal}.subject_correspondent_domain || ':' || ?5 || ':' || ${signal}.signal_id)`;
        const columns = `tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at`;
        const newestFirst = `ORDER BY observed_at DESC, signal_id DESC
          LIMIT ${String(INBOUND_ALERT_BATCH_LIMIT)}`;
        const unraised = await prepareTenantScoped(
          database,
          tenantId,
          `/* inbound-alert:signal-unraised-batch */
         SELECT ${columns}
           FROM (SELECT ${columns} FROM inbound_signal
                  WHERE tenant_id = ?1 AND kind = ?2 ${scope}
                  ${newestFirst}) AS latest
          WHERE ${notRaised("latest")}
          UNION
         SELECT ${columns}
           FROM (SELECT ${columns} FROM inbound_signal AS signal
                  WHERE tenant_id = ?1 AND kind = ?2 ${scope} AND observed_at >= ?3
                    AND ${notRaised("signal")}
                  ${newestFirst}) AS caught_up
          ${newestFirst}`,
          [
            kind,
            new Date(once.now.getTime() - INBOUND_ALERT_CATCH_UP_MS).toISOString(),
            String(once.ruleId),
            once.eventType,
            ...(domain === null ? [] : [domain]),
          ],
        ).all();
        return (unraised.results as InboundSignalRow[]).map((row) =>
          signalFromRow(row, tenantId, domain, kind),
        );
      }
      const result = await prepareTenantScoped(
        database,
        tenantId,
        domain === null
          ? `/* inbound-alert:signal-tenant-batch */
         SELECT tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at
           FROM inbound_signal
          WHERE tenant_id = ? AND kind = ?
          ORDER BY observed_at DESC, signal_id DESC
          LIMIT ${String(INBOUND_ALERT_BATCH_LIMIT)}`
          : `/* inbound-alert:signal-domain-batch */
         SELECT tenant_id, signal_id, kind, subject_correspondent_domain,
                evidence_json, observed_at
           FROM inbound_signal
          WHERE tenant_id = ?
            AND subject_correspondent_domain = ?
            AND kind = ?
          ORDER BY observed_at DESC, signal_id DESC
          LIMIT ${String(INBOUND_ALERT_BATCH_LIMIT)}`,
        domain === null ? [kind] : [domain, kind],
      ).all();
      return (result.results as InboundSignalRow[]).map((row) =>
        signalFromRow(row, tenantId, domain, kind),
      );
    },
    async loadPosture(tenantId, correspondentDomain) {
      const domain = correspondentDomain === null ? null : normalizedDomain(correspondentDomain);
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        domain === null
          ? `/* inbound-alert:posture-tenant */
         SELECT tenant_id, correspondent_domain, assessed_at,
                dmarc_record_validity, dmarc_policy_strength, mta_sts_state,
                score, previous_score, regression_detected
           FROM correspondent_posture
          WHERE tenant_id = ? AND regression_detected = 1
          ORDER BY assessed_at DESC, correspondent_domain
          LIMIT 1`
          : `/* inbound-alert:posture-domain */
         SELECT tenant_id, correspondent_domain, assessed_at,
                dmarc_record_validity, dmarc_policy_strength, mta_sts_state,
                score, previous_score, regression_detected
           FROM correspondent_posture
          WHERE tenant_id = ? AND correspondent_domain = ?
          LIMIT 1`,
        domain === null ? [] : [domain],
      ).first()) as InboundPostureRow | null;
      return row === null ? null : postureFromRow(row, tenantId, domain);
    },
    async listRegressedPostures(tenantId, correspondentDomain, once) {
      const domain = correspondentDomain === null ? null : normalizedDomain(correspondentDomain);
      const scope = domain === null ? "" : "AND correspondent_domain = ?2";
      const first = domain === null ? 2 : 3;
      // A regression is identified by the assessment that found the score drop: the next assessment
      // of an unchanged posture clears the flag. Its event key is the one built by eventKey() below.
      // Alerted regressions are left out before the limit, so that none hides behind them.
      const notRaised =
        once === undefined
          ? ""
          : `AND NOT EXISTS (
              SELECT 1 FROM alert_event AS raised
               WHERE raised.tenant_id = ?1
                 AND raised.event_key =
                     ?${String(first)} || ':' || posture.correspondent_domain || ':' || ?${String(first + 1)}
                     || ':' || posture.assessed_at)`;
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `/* inbound-alert:posture-batch */
         SELECT tenant_id, correspondent_domain, assessed_at,
                dmarc_record_validity, dmarc_policy_strength, mta_sts_state,
                score, previous_score, regression_detected
           FROM correspondent_posture AS posture
          WHERE tenant_id = ?1 AND regression_detected = 1 ${scope}
            ${notRaised}
          ORDER BY assessed_at DESC, correspondent_domain
          LIMIT ${String(INBOUND_ALERT_BATCH_LIMIT)}`,
        [
          ...(domain === null ? [] : [domain]),
          ...(once === undefined ? [] : [String(once.ruleId), once.eventType]),
        ],
      ).all();
      return (result.results as InboundPostureRow[]).map((row) =>
        postureFromRow(row, tenantId, domain),
      );
    },
  };
}

export function createInboundSpoofEvaluator(
  provider: InboundAlertObservationProvider,
): AlertRuleEvaluatorV1 {
  return createSignalEvaluator(
    provider,
    INBOUND_SPOOF_RULE_TYPE,
    "self-spoof",
    INBOUND_SPOOF_EVENT_TYPE,
    "domain",
  );
}

export function createLookalikeCorrespondentEvaluator(
  provider: InboundAlertObservationProvider,
): AlertRuleEvaluatorV1 {
  return createSignalEvaluator(
    provider,
    LOOKALIKE_CORRESPONDENT_RULE_TYPE,
    "lookalike",
    LOOKALIKE_CORRESPONDENT_EVENT_TYPE,
    "tenant",
  );
}

export function createFirstContactSurgeEvaluator(
  provider: InboundAlertObservationProvider,
): AlertRuleEvaluatorV1 {
  return createSignalEvaluator(
    provider,
    FIRST_CONTACT_SURGE_RULE_TYPE,
    "first-contact-surge",
    FIRST_CONTACT_SURGE_EVENT_TYPE,
    "tenant",
  );
}

export function createCorrespondentPostureRegressionEvaluator(
  provider: InboundAlertObservationProvider,
): AlertRuleEvaluatorV1 {
  return {
    ruleType: CORRESPONDENT_POSTURE_RULE_TYPE,
    scopeKind: "tenant",
    async evaluate(context) {
      evaluationTenant(context, CORRESPONDENT_POSTURE_RULE_TYPE);
      const minimumDrop = nonnegativeThreshold(context, CORRESPONDENT_POSTURE_RULE_TYPE);
      const postures =
        provider.listRegressedPostures !== undefined
          ? await provider.listRegressedPostures(context.tenantId, null, {
              ruleId: context.rule.ruleId,
              eventType: CORRESPONDENT_POSTURE_EVENT_TYPE,
              now: context.now,
            })
          : await singleAsArray(() => provider.loadPosture(context.tenantId, null));
      const emitted: AlertEvaluationSignal[] = [];
      for (const posture of postures) {
        if (!posture.regressionDetected) continue;
        if (!Number.isFinite(Date.parse(posture.assessedAt))) {
          throw new Error("correspondent posture provider returned an invalid observation");
        }
        if (posture.score === null || posture.previousScore === null) {
          throw new Error("correspondent posture regression has no comparable scores");
        }
        const drop = posture.previousScore - posture.score;
        if (!Number.isSafeInteger(drop) || drop <= 0) {
          throw new Error("correspondent posture regression scores are inconsistent");
        }
        if (drop < minimumDrop) continue;
        emitted.push({
          value: drop,
          eventType: CORRESPONDENT_POSTURE_EVENT_TYPE,
          severity: context.rule.severity,
          eventKey: eventKey(
            context,
            normalizedDomain(posture.correspondentDomain),
            CORRESPONDENT_POSTURE_EVENT_TYPE,
            posture.assessedAt,
          ),
          detail: JSON.stringify({
            evidence: {
              correspondentDomain: posture.correspondentDomain,
              assessedAt: posture.assessedAt,
            },
            previousScore: posture.previousScore,
            score: posture.score,
            drop,
            dmarcRecordValidity: posture.dmarcRecordValidity,
            dmarcPolicyStrength: posture.dmarcPolicyStrength,
            mtaStsState: posture.mtaStsState,
          }),
        });
      }
      return collapseSignals(emitted);
    },
  };
}

export function createInboundAlertEvaluators(
  provider: InboundAlertObservationProvider,
): readonly AlertRuleEvaluatorV1[] {
  return Object.freeze([
    createInboundSpoofEvaluator(provider),
    createCorrespondentPostureRegressionEvaluator(provider),
    createLookalikeCorrespondentEvaluator(provider),
    createFirstContactSurgeEvaluator(provider),
    createSignalEvaluator(
      provider,
      "reply-to-mismatch",
      "reply-to-mismatch",
      "reply-to-mismatch",
      "tenant",
    ),
  ]);
}

function createSignalEvaluator(
  provider: InboundAlertObservationProvider,
  ruleType: string,
  kind: InboundSignalKind,
  eventType: string,
  scopeKind: "domain" | "tenant",
): AlertRuleEvaluatorV1 {
  return {
    ruleType,
    scopeKind,
    async evaluate(context) {
      const domain = scopeKind === "domain" ? evaluationDomain(context, ruleType) : null;
      if (scopeKind === "tenant") evaluationTenant(context, ruleType);
      const threshold = nonnegativeThreshold(context, ruleType);
      const observations =
        provider.listSignals !== undefined
          ? await provider.listSignals(
              context.tenantId,
              domain,
              kind,
              // A surge has its own age limit instead: see FIRST_CONTACT_SURGE_MAX_AGE_MS.
              kind === "first-contact-surge"
                ? undefined
                : { ruleId: context.rule.ruleId, eventType, now: context.now },
            )
          : await singleAsArray(() => provider.latestSignal(context.tenantId, domain, kind));
      const emitted: AlertEvaluationSignal[] = [];
      for (const signal of observations) {
        if (
          (domain !== null && signal.subjectCorrespondentDomain !== domain) ||
          signal.kind !== kind
        ) {
          throw new Error(`${ruleType} provider returned an unrelated inbound signal`);
        }
        if (signal.signalId.trim() === "" || signal.signalId.length > 512) {
          throw new Error(`${ruleType} provider returned an invalid signal id`);
        }
        if (!Number.isFinite(Date.parse(signal.observedAt))) {
          throw new Error(`${ruleType} provider returned an invalid signal timestamp`);
        }
        if (
          kind === "first-contact-surge" &&
          context.now.getTime() - Date.parse(signal.observedAt) >= FIRST_CONTACT_SURGE_MAX_AGE_MS
        ) {
          continue;
        }
        const evidence = safeEvidence(signal.evidence);
        const value = signalValue(kind, evidence);
        if (value === null || value < threshold) continue;
        emitted.push({
          value,
          eventType,
          severity: context.rule.severity,
          eventKey: eventKey(
            context,
            normalizedDomain(signal.subjectCorrespondentDomain),
            eventType,
            signal.signalId,
          ),
          detail: JSON.stringify({
            evidence: {
              signalId: signal.signalId,
              kind: signal.kind,
              subjectCorrespondentDomain: signal.subjectCorrespondentDomain,
              observedAt: signal.observedAt,
            },
            value,
            signal: evidence,
          }),
        });
      }
      return collapseSignals(emitted);
    },
  };
}

async function singleAsArray<T>(loader: () => Promise<T | null>): Promise<readonly T[]> {
  const item = await loader();
  return item === null ? [] : [item];
}

function collapseSignals(signals: readonly AlertEvaluationSignal[]): AlertRuleEvaluation | null {
  const [first, ...rest] = signals;
  if (first === undefined) return null;
  return rest.length === 0 ? first : { ...first, additionalSignals: rest };
}

function evaluationTenant(context: AlertRuleEvaluationContext, ruleType: string): void {
  if (context.policyDomain !== null || context.rule.subjectDomain != null) {
    throw new Error(`${ruleType} evaluation must be tenant-scoped`);
  }
}

function evaluationDomain(context: AlertRuleEvaluationContext, ruleType: string): string {
  if (context.policyDomain === null) {
    throw new Error(`${ruleType} evaluation must be domain-scoped`);
  }
  const domain = normalizedDomain(context.policyDomain);
  if (
    context.rule.subjectDomain !== undefined &&
    context.rule.subjectDomain !== null &&
    normalizedDomain(context.rule.subjectDomain) !== domain
  ) {
    throw new Error(`${ruleType} rule subject does not match its evaluation domain`);
  }
  return domain;
}

function nonnegativeThreshold(context: AlertRuleEvaluationContext, ruleType: string): number {
  const threshold = context.config.threshold;
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error(`${ruleType} threshold is invalid`);
  }
  return threshold;
}

function eventKey(
  context: AlertRuleEvaluationContext,
  domain: string,
  eventType: string,
  evidenceId: string,
): string {
  return `${String(context.rule.ruleId)}:${domain}:${eventType}:${evidenceId}`;
}

function signalValue(
  kind: InboundSignalKind,
  evidence: Readonly<Record<string, unknown>>,
): number | null {
  if (kind !== "first-contact-surge") return 1;
  for (const key of [
    "firstContactMessages",
    "firstContactCount",
    "messageCount",
    "surgeCount",
    "volume",
    "count",
  ]) {
    const value = evidence[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

interface InboundSignalRow {
  readonly tenant_id: unknown;
  readonly signal_id: unknown;
  readonly kind: unknown;
  readonly subject_correspondent_domain: unknown;
  readonly evidence_json: unknown;
  readonly observed_at: unknown;
}

interface InboundPostureRow {
  readonly tenant_id: unknown;
  readonly correspondent_domain: unknown;
  readonly assessed_at: unknown;
  readonly dmarc_record_validity: unknown;
  readonly dmarc_policy_strength: unknown;
  readonly mta_sts_state: unknown;
  readonly score: unknown;
  readonly previous_score: unknown;
  readonly regression_detected: unknown;
}

function signalFromRow(
  row: InboundSignalRow,
  tenantId: string,
  expectedDomain: string | null,
  expectedKind: InboundSignalKind,
): InboundAlertSignalObservation {
  if (row.tenant_id !== tenantId) throw new Error("inbound alert signal crossed tenant boundary");
  if (
    typeof row.signal_id !== "string" ||
    row.signal_id.trim() === "" ||
    row.signal_id.length > 512
  ) {
    throw new Error("inbound alert signal id is invalid");
  }
  if (row.kind !== expectedKind) throw new Error("inbound alert signal kind is invalid");
  if (typeof row.subject_correspondent_domain !== "string") {
    throw new Error("inbound alert signal domain is invalid");
  }
  const subjectDomain = normalizedDomain(row.subject_correspondent_domain);
  if (expectedDomain !== null && subjectDomain !== expectedDomain) {
    throw new Error("inbound alert signal crossed its domain boundary");
  }
  const observedAt = requiredTimestamp(row.observed_at, "inbound alert signal timestamp");
  return Object.freeze({
    signalId: row.signal_id,
    kind: expectedKind,
    subjectCorrespondentDomain: subjectDomain,
    evidence: parseEvidence(row.evidence_json),
    observedAt,
  });
}

function postureFromRow(
  row: InboundPostureRow,
  tenantId: string,
  expectedDomain: string | null,
): InboundAlertPostureObservation {
  if (row.tenant_id !== tenantId) throw new Error("inbound alert posture crossed tenant boundary");
  if (typeof row.correspondent_domain !== "string") {
    throw new Error("inbound alert posture domain is invalid");
  }
  const correspondentDomain = normalizedDomain(row.correspondent_domain);
  if (expectedDomain !== null && correspondentDomain !== expectedDomain) {
    throw new Error("inbound alert posture crossed its domain boundary");
  }
  const assessedAt = requiredTimestamp(row.assessed_at, "inbound alert posture timestamp");
  const score = optionalScore(row.score);
  const previousScore = optionalScore(row.previous_score);
  if (row.regression_detected !== 0 && row.regression_detected !== 1) {
    throw new Error("inbound alert posture regression state is invalid");
  }
  if (
    row.dmarc_record_validity !== "valid" &&
    row.dmarc_record_validity !== "absent" &&
    row.dmarc_record_validity !== "malformed" &&
    row.dmarc_record_validity !== "unavailable"
  ) {
    throw new Error("inbound alert posture DMARC state is invalid");
  }
  if (
    row.dmarc_policy_strength !== "none" &&
    row.dmarc_policy_strength !== "quarantine" &&
    row.dmarc_policy_strength !== "reject" &&
    row.dmarc_policy_strength !== "unavailable"
  ) {
    throw new Error("inbound alert posture DMARC policy is invalid");
  }
  if (
    row.mta_sts_state !== "enforced" &&
    row.mta_sts_state !== "testing" &&
    row.mta_sts_state !== "none" &&
    row.mta_sts_state !== "absent" &&
    row.mta_sts_state !== "malformed" &&
    row.mta_sts_state !== "unavailable"
  ) {
    throw new Error("inbound alert posture MTA-STS state is invalid");
  }
  if (
    row.regression_detected === 1 &&
    (score === null || previousScore === null || score >= previousScore)
  ) {
    throw new Error("inbound alert posture regression scores are inconsistent");
  }
  return Object.freeze({
    correspondentDomain,
    assessedAt,
    dmarcRecordValidity: row.dmarc_record_validity,
    dmarcPolicyStrength: row.dmarc_policy_strength,
    mtaStsState: row.mta_sts_state,
    score,
    previousScore,
    regressionDetected: row.regression_detected === 1,
  });
}

function parseEvidence(value: unknown): Readonly<Record<string, unknown>> {
  if (
    typeof value !== "string" ||
    value.length > 16_384 ||
    new TextEncoder().encode(value).byteLength > 16_384
  ) {
    throw new Error("inbound alert signal evidence is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("inbound alert signal evidence is invalid");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("inbound alert signal evidence is invalid");
  }
  return safeEvidence(parsed as Record<string, unknown>);
}

function safeEvidence(
  value: Record<string, unknown>,
  depth = 0,
): Readonly<Record<string, unknown>> {
  if (depth >= 4) return Object.freeze({});
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (/(?:body|subject|raw|local[-_]?part|message[-_]?content|r2[-_]?key)/iu.test(key)) continue;
    result[key.slice(0, 96)] = safeEvidenceValue(item, depth);
  }
  return Object.freeze(result);
}

function safeEvidenceValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return value.slice(0, 253);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value))
    return Object.freeze(value.slice(0, 32).map((item) => safeEvidenceValue(item, depth + 1)));
  if (typeof value === "object") return safeEvidence(value as Record<string, unknown>, depth + 1);
  return null;
}

function optionalScore(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) {
    throw new Error("inbound alert posture score is invalid");
  }
  return value;
}

function requiredTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function normalizedDomain(value: string): string {
  const domain = parseDomain(value, { minLabels: 2 });
  if (domain === null) throw new Error("inbound alert domain is invalid");
  return domain;
}
