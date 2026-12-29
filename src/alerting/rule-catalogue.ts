/**
 * The one description of each alert rule: what the console calls it, which domains it covers, what
 * wakes it early, its extra settings and the settings a new rule starts with. How a rule decides to
 * fire is in `evaluators/`.
 *
 * Rule names and parameter keys are stored in `alert_rule`, so changing one needs a migration.
 * The console bundles this file: keep it free of imports.
 */

/** Work that has just finished and may have changed what a rule sees. */
export type AlertWakeSource =
  "assessment" | "ingest" | "inbound" | "lookalike" | "portfolio" | "correspondent";

interface AlertRuleField {
  readonly key: string;
  readonly label: string;
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  readonly required?: boolean;
}

interface AlertRuleDefaults {
  readonly severity: "critical" | "warn";
  readonly delivery: "immediate" | "digest";
  readonly threshold: number;
  readonly evaluationIntervalSeconds: number;
  readonly parameters?: Readonly<Record<string, number>>;
}

interface AlertRule {
  readonly name: string;
  readonly description: string;
  readonly icon: "search" | "trend" | "change" | "warning" | "pulse" | "shield";
  /**
   * - `one-domain`: each monitored domain has its own stored rule.
   * - `chosen-domains`: one stored rule, checked for each domain in its scope.
   * - `tenant`: one stored rule, checked once for the whole tenant. Its scope setting has no effect.
   */
  readonly scope: "one-domain" | "chosen-domains" | "tenant";
  /** Empty means the rule waits for its evaluation interval. */
  readonly wokenBy: readonly AlertWakeSource[];
  /** Settings beyond the ones every rule has. */
  readonly fields?: readonly AlertRuleField[];
  /** Adding a domain creates the rule, turned off, with these. Absent: only a migration creates it. */
  readonly defaults?: AlertRuleDefaults;
}

const HOUR = 3_600;
const DAY = 86_400;

/** Confirmed event claims are retained for 30 days by the tenant coordinator. */
export const MAX_ALERT_COOLDOWN_SECONDS = 30 * DAY;

const DAILY_WARNING = {
  severity: "warn",
  delivery: "digest",
  threshold: 1,
  evaluationIntervalSeconds: DAY,
} as const;

export const ALERT_RULES = {
  "new-sender": {
    name: "New sender detected",
    description:
      "Fires when a previously unseen source crosses the configured daily message floor. Approved and muted sources do not fire.",
    icon: "search",
    scope: "chosen-domains",
    wokenBy: ["ingest"],
  },
  "compliance-posture-regression": {
    name: "Compliance regression",
    description:
      "Compares the current aligned pass rate and posture score with the configured trailing baseline.",
    icon: "trend",
    scope: "chosen-domains",
    wokenBy: ["assessment", "ingest"],
    fields: [
      { key: "minimumDropPercentagePoints", label: "Minimum drop (percentage points)", min: 0 },
      { key: "minimumComparedMessages", label: "Minimum compared messages", min: 0, integer: true },
    ],
  },
  "dns-drift-policy-downgrade": {
    name: "DNS records changed or policy weakened",
    description:
      "Fires when monitored email-security records change or disappear outside an acknowledged product workflow.",
    icon: "change",
    scope: "chosen-domains",
    wokenBy: ["assessment"],
  },
  "failure-spike-delivery-health": {
    name: "Authentication failures or TLS delivery problems",
    description:
      "Fires on authentication failures above baseline or reported TLS delivery failures after enough baseline data exists.",
    icon: "warning",
    scope: "chosen-domains",
    wokenBy: ["ingest"],
    fields: [
      { key: "minimumBaselineDays", label: "Minimum baseline (days)", min: 0 },
      { key: "minimumSpikePercentagePoints", label: "Minimum spike (percentage points)", min: 0 },
      { key: "minimumComparedMessages", label: "Minimum compared messages", min: 0 },
    ],
  },
  "ingest-pipeline-health": {
    name: "Unexpected report formats or errors",
    description:
      "Tracks unknown and malformed ingest volume against baseline. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: ["ingest"],
    fields: [{ key: "spikeMultiplier", label: "Spike multiplier", min: 1 }],
  },
  "no-report": {
    name: "No DMARC aggregate report",
    description:
      "Fires when an active sending domain has no admitted DMARC aggregate report by its configured interval.",
    icon: "pulse",
    scope: "one-domain",
    wokenBy: [],
    fields: [
      {
        key: "expectedReportIntervalSeconds",
        label: "Expected DMARC report interval (seconds)",
        min: 1,
        max: 31_536_000,
        integer: true,
        required: true,
      },
    ],
    defaults: {
      severity: "warn",
      delivery: "digest",
      threshold: 1,
      evaluationIntervalSeconds: HOUR,
      parameters: { expectedReportIntervalSeconds: DAY },
    },
  },
  "ingest-pipeline-quiet": {
    name: "Incoming reports stopped",
    description:
      "Fires when tenant-attributed SMTP receipts stop beyond the earliest applicable domain deadline. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: [],
    defaults: {
      severity: "critical",
      delivery: "immediate",
      threshold: 1,
      evaluationIntervalSeconds: HOUR,
    },
  },
  lookalike: {
    name: "Lookalike certificate",
    description: "Alerts on undismissed lookalike certificates with live DNS records.",
    icon: "warning",
    scope: "one-domain",
    wokenBy: ["lookalike"],
    defaults: DAILY_WARNING,
  },
  "bimi-expiry": {
    name: "BIMI certificate expiry",
    description: "Warns when a mark certificate has 30, 14 or 7 days left.",
    icon: "warning",
    scope: "one-domain",
    wokenBy: ["assessment"],
    defaults: DAILY_WARNING,
  },
  "registration-change": {
    name: "Registration change",
    description: "Tracks material registration changes for monitored domains.",
    icon: "change",
    scope: "one-domain",
    wokenBy: ["portfolio"],
    fields: [{ key: "expiryWarningDays", label: "Expiry warning (days)" }],
    defaults: DAILY_WARNING,
  },
  "dependency-failure": {
    name: "Dependency failure",
    description: "Tracks failures in discovered email-delivery dependencies.",
    icon: "warning",
    scope: "one-domain",
    wokenBy: ["portfolio"],
    defaults: DAILY_WARNING,
  },
  "lockdown-drift": {
    name: "Non-sending DNS protection changed",
    description: "Tracks drift from the generated non-sending lockdown posture.",
    icon: "shield",
    scope: "one-domain",
    wokenBy: ["portfolio"],
    defaults: DAILY_WARNING,
  },
  "dkim-selector-health": {
    name: "DKIM selector health",
    description:
      "Fires when a DKIM selector's key changes, is retired or is revoked, when a key is short or in test mode, or when a key is due for rotation.",
    icon: "pulse",
    scope: "one-domain",
    wokenBy: ["assessment"],
    defaults: { ...DAILY_WARNING, delivery: "immediate" },
  },
  "mx-tls-expiry": {
    name: "MX TLS certificate expiry",
    description: "Warns when a mail server's TLS certificate has 30, 14 or 7 days left.",
    icon: "pulse",
    scope: "one-domain",
    wokenBy: ["assessment"],
    defaults: { ...DAILY_WARNING, delivery: "immediate" },
  },
  "spf-budget-exhausted": {
    name: "SPF lookup budget",
    description: "Fires when the SPF record needs 10 or more DNS lookups. The limit is 10.",
    icon: "pulse",
    scope: "one-domain",
    wokenBy: ["assessment"],
    defaults: { ...DAILY_WARNING, delivery: "immediate" },
  },
  "inbound-spoof-observed": {
    name: "Possible impersonation of your domain",
    description:
      "Fires when a message you received claims to come from your domain and failed DMARC.",
    icon: "pulse",
    scope: "one-domain",
    wokenBy: ["inbound"],
    defaults: {
      severity: "critical",
      delivery: "immediate",
      threshold: 1,
      evaluationIntervalSeconds: HOUR,
    },
  },
  "correspondent-posture-regression": {
    name: "Sender’s email security weakened",
    description:
      "Fires when the email security score of a domain that writes to you drops by the threshold or more. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: ["correspondent"],
    // The threshold is a drop in score points.
    defaults: {
      severity: "critical",
      delivery: "immediate",
      threshold: 10,
      evaluationIntervalSeconds: HOUR,
    },
  },
  "lookalike-correspondent-observed": {
    name: "Lookalike sender domain detected",
    description:
      "Fires when a message you received comes from a domain that looks like one of yours. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: ["inbound"],
    defaults: {
      severity: "warn",
      delivery: "digest",
      threshold: 1,
      evaluationIntervalSeconds: HOUR,
    },
  },
  "first-contact-surge": {
    name: "Spike in mail from new senders",
    description:
      "Fires when a receiving channel gets mail from at least 5 new senders in a day and three times its usual number. It needs mail on 4 of the last 7 days first. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: ["inbound"],
    // The threshold is the number of new senders in the day. Fewer than 5 is never a spike.
    defaults: {
      severity: "warn",
      delivery: "digest",
      threshold: 5,
      evaluationIntervalSeconds: HOUR,
    },
  },
  "reply-to-mismatch": {
    name: "Reply-To domain differs from sender",
    description:
      "Fires when the Reply-To address of a message you received uses a different domain from its sender. This rule is always tenant-wide.",
    icon: "pulse",
    scope: "tenant",
    wokenBy: ["inbound"],
    defaults: {
      severity: "warn",
      delivery: "immediate",
      threshold: 1,
      evaluationIntervalSeconds: HOUR,
    },
  },
} as const satisfies Readonly<Record<string, AlertRule>>;

export type AlertRuleType = keyof typeof ALERT_RULES;

const alertRuleTypes = Object.keys(ALERT_RULES) as AlertRuleType[];

/** Look up a stored rule name. Undefined when this version does not know it. */
export function alertRule(ruleType: string): AlertRule | undefined {
  return Object.hasOwn(ALERT_RULES, ruleType) ? ALERT_RULES[ruleType as AlertRuleType] : undefined;
}

/** Name a rule without showing a raw ID, including when the console does not recognise it. */
export function alertRuleDisplayName(ruleType: string): string {
  return alertRule(ruleType)?.name ?? "Unrecognised alert rule";
}

/** Whether each stored rule of this type belongs to one monitored domain. */
export function isOneDomainRule(ruleType: string): boolean {
  return alertRule(ruleType)?.scope === "one-domain";
}

export function alertRulesWokenBy(source: AlertWakeSource): readonly AlertRuleType[] {
  return alertRuleTypes.filter((ruleType) => alertRule(ruleType)?.wokenBy.includes(source));
}

/** The rules that adding a domain creates, in the order it creates them. */
export function alertRulesCreatedWithDomain(): readonly AlertRuleType[] {
  return alertRuleTypes.filter((ruleType) => alertRule(ruleType)?.defaults !== undefined);
}

/** The settings a new rule is stored with when `domain` is added. */
export function alertRuleDefaultConfig(ruleType: AlertRuleType, domain: string) {
  const defaults = alertRule(ruleType)?.defaults;
  if (defaults === undefined) throw new Error(`${ruleType} has no default settings`);
  return {
    configVersion: 1 as const,
    delivery: defaults.delivery,
    scope: isOneDomainRule(ruleType) ? [domain] : ("all" as const),
    channelIds: [],
    threshold: defaults.threshold,
    evaluationIntervalSeconds: defaults.evaluationIntervalSeconds,
    dedupeWindowSeconds: DAY,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { severity: defaults.severity, ...defaults.parameters },
  };
}
