import type { AlertSeverity } from "../shared/types";
import type { AlertRuleConfigV1 } from "./engine";

/**
 * Inbound rules are deliberately kept out of the shipped rule inventory until
 * their signal producers and the coordinator wiring are accepted together.
 * These defaults are the local, disabled-by-default artifact that both pieces
 * can consume without inventing a second configuration shape.
 */
export const INBOUND_ALERT_RULE_TYPES = [
  "inbound-spoof-observed",
  "correspondent-posture-regression",
  "lookalike-correspondent-observed",
  "first-contact-surge",
  "reply-to-mismatch",
] as const;

export type InboundAlertRuleType = (typeof INBOUND_ALERT_RULE_TYPES)[number];

export interface InboundAlertRuleDefault {
  readonly ruleType: InboundAlertRuleType;
  /** Provisioners must copy this as `is_enabled = 0` until an operator opts in. */
  readonly enabled: false;
  readonly config: AlertRuleConfigV1;
}

const EVALUATION_INTERVAL_SECONDS = 3_600;
const DEDUPE_WINDOW_SECONDS = 86_400;

function config(
  severity: AlertSeverity,
  delivery: AlertRuleConfigV1["delivery"],
  threshold: number,
): AlertRuleConfigV1 {
  return Object.freeze({
    configVersion: 1,
    delivery,
    scope: "all",
    channelIds: Object.freeze([]),
    threshold,
    evaluationIntervalSeconds: EVALUATION_INTERVAL_SECONDS,
    dedupeWindowSeconds: DEDUPE_WINDOW_SECONDS,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: Object.freeze([]),
    parameters: Object.freeze({ severity }),
  });
}

/**
 * The threshold is one observed signal for the two event-backed rules. A
 * posture threshold is a score-point drop; a first-contact threshold is the
 * number of first-contact messages in the surge evidence.
 */
export const INBOUND_ALERT_RULE_DEFAULTS: readonly InboundAlertRuleDefault[] = Object.freeze([
  Object.freeze({
    ruleType: "inbound-spoof-observed",
    enabled: false,
    config: config("critical", "immediate", 1),
  }),
  Object.freeze({
    ruleType: "correspondent-posture-regression",
    enabled: false,
    config: config("critical", "immediate", 10),
  }),
  Object.freeze({
    ruleType: "lookalike-correspondent-observed",
    enabled: false,
    config: config("warn", "digest", 1),
  }),
  Object.freeze({
    ruleType: "first-contact-surge",
    enabled: false,
    config: config("warn", "digest", 5),
  }),
  Object.freeze({
    ruleType: "reply-to-mismatch",
    enabled: false,
    config: config("warn", "immediate", 1),
  }),
]);

export function isInboundAlertRuleType(value: string): value is InboundAlertRuleType {
  return (INBOUND_ALERT_RULE_TYPES as readonly string[]).includes(value);
}

export function inboundAlertRuleDefault(ruleType: InboundAlertRuleType): InboundAlertRuleDefault {
  const definition = INBOUND_ALERT_RULE_DEFAULTS.find(
    (candidate) => candidate.ruleType === ruleType,
  );
  if (definition === undefined) throw new Error(`unknown inbound alert rule type: ${ruleType}`);
  return definition;
}
