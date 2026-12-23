import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseAlertRuleConfig } from "../../src/alerting/engine";
import {
  ALERT_RULES,
  type AlertRuleType,
  type AlertWakeSource,
  alertRule,
  alertRuleDefaultConfig,
  alertRuleDisplayName,
  alertRulesCreatedWithDomain,
  alertRulesWokenBy,
  isOneDomainRule,
} from "../../src/alerting/rule-catalogue";
import { defaultAlertEvaluators } from "../../src/coordination/handlers";
import { migratedDatabase } from "../support/migrated-database";

const DOMAIN = "monitored.example.invalid";
const ruleTypes = Object.keys(ALERT_RULES) as AlertRuleType[];

describe("alert rule catalogue", () => {
  it("describes exactly the rules that have an evaluator, with the same reach", () => {
    // Evaluators only read the database when they run.
    const evaluators = defaultAlertEvaluators({} as D1Database, "reports.example.invalid");

    expect(evaluators.map(({ ruleType }) => ruleType).toSorted()).toEqual(ruleTypes.toSorted());
    for (const { ruleType, scopeKind } of evaluators) {
      expect([ruleType, alertRule(ruleType)?.scope === "tenant"]).toEqual([
        ruleType,
        scopeKind === "tenant",
      ]);
    }
  });

  it("names and describes every rule differently", () => {
    for (const text of ["name", "description"] as const) {
      const values = ruleTypes.map((ruleType) => ALERT_RULES[ruleType][text].trim());
      expect(values).not.toContain("");
      expect(new Set(values).size).toBe(ruleTypes.length);
    }
  });

  it("wakes each rule after the work that can change its answer", () => {
    const expected: Record<AlertWakeSource, readonly AlertRuleType[]> = {
      assessment: [
        "bimi-expiry",
        "compliance-posture-regression",
        "dkim-selector-health",
        "dns-drift-policy-downgrade",
        "mx-tls-expiry",
        "spf-budget-exhausted",
      ],
      ingest: [
        "compliance-posture-regression",
        "failure-spike-delivery-health",
        "ingest-pipeline-health",
        "new-sender",
      ],
      inbound: [
        "first-contact-surge",
        "inbound-spoof-observed",
        "lookalike-correspondent-observed",
        "reply-to-mismatch",
      ],
      lookalike: ["lookalike"],
      portfolio: ["dependency-failure", "lockdown-drift", "registration-change"],
      correspondent: ["correspondent-posture-regression"],
    };
    const sources = Object.keys(expected) as AlertWakeSource[];
    expect(
      Object.fromEntries(sources.map((source) => [source, alertRulesWokenBy(source).toSorted()])),
    ).toEqual(expected);

    // These wait for their evaluation interval.
    const woken = new Set(Object.values(expected).flat());
    expect(ruleTypes.filter((ruleType) => !woken.has(ruleType)).toSorted()).toEqual([
      "ingest-pipeline-quiet",
      "no-report",
    ]);
  });

  it("knows which stored rules belong to one domain", () => {
    expect(ruleTypes.filter(isOneDomainRule).toSorted()).toEqual([
      "bimi-expiry",
      "dependency-failure",
      "dkim-selector-health",
      "inbound-spoof-observed",
      "lockdown-drift",
      "lookalike",
      "mx-tls-expiry",
      "no-report",
      "registration-change",
      "spf-budget-exhausted",
    ]);
  });

  it("covers every rule a migration creates, and those are the ones without defaults", () => {
    const seeded = migratedDatabase()
      .prepare("SELECT DISTINCT rule_type FROM alert_rule")
      .all()
      .map((row) => String(row.rule_type));
    const created = new Set<string>(alertRulesCreatedWithDomain());

    expect(seeded.filter((ruleType) => alertRule(ruleType) === undefined)).toEqual([]);
    expect(seeded.filter((ruleType) => !created.has(ruleType)).toSorted()).toEqual(
      ruleTypes.filter((ruleType) => !created.has(ruleType)).toSorted(),
    );
  });

  it("starts every rule with settings that parse, no delivery channel and the right scope", () => {
    for (const ruleType of alertRulesCreatedWithDomain()) {
      const config = alertRuleDefaultConfig(ruleType, DOMAIN);
      const parsed = parseAlertRuleConfig(JSON.stringify(config), config.parameters.severity);
      expect(parsed).toEqual(config);
      expect(parsed.channelIds).toEqual([]);
      expect(parsed.suppressions).toEqual([]);
      expect(parsed.scope).toEqual(isOneDomainRule(ruleType) ? [DOMAIN] : "all");
    }
  });

  it("starts the inbound rules with a conservative cadence and dedupe", () => {
    const shared = { configVersion: 1, evaluationIntervalSeconds: 3_600 };
    const expected = {
      "inbound-spoof-observed": {
        delivery: "immediate",
        threshold: 1,
        dedupeWindowSeconds: 86_400,
        parameters: { severity: "critical" },
      },
      "correspondent-posture-regression": {
        delivery: "immediate",
        threshold: 10,
        parameters: { severity: "critical" },
      },
      "lookalike-correspondent-observed": {
        delivery: "digest",
        threshold: 1,
        parameters: { severity: "warn" },
      },
      "first-contact-surge": {
        delivery: "digest",
        threshold: 5,
        parameters: { severity: "warn" },
      },
      "reply-to-mismatch": {
        delivery: "immediate",
        threshold: 1,
        parameters: { severity: "warn" },
      },
    } as const;
    for (const [ruleType, config] of Object.entries(expected)) {
      expect(alertRuleDefaultConfig(ruleType as AlertRuleType, DOMAIN)).toMatchObject({
        ...shared,
        ...config,
      });
    }
  });

  it("recognises only the closed rule-type set", () => {
    for (const ruleType of ruleTypes) expect(alertRule(ruleType)).toBe(ALERT_RULES[ruleType]);
    for (const unknown of ["inbound-spoof", "first-contact-surge ", "constructor", "toString"]) {
      expect(alertRule(unknown)).toBeUndefined();
      expect(isOneDomainRule(unknown)).toBe(false);
      expect(alertRuleDisplayName(unknown)).toBe("Unrecognised alert rule");
    }
  });

  it("lists every rule in the operator documentation", () => {
    const page = readFileSync(
      join(import.meta.dirname, "..", "..", "docs", "alerting", "rules-and-channels.md"),
      "utf8",
    );
    const documented = [...page.matchAll(/^\| `([a-z-]+)` \|/gmu)].map((match) => match[1]);
    expect(documented.toSorted()).toEqual(ruleTypes.toSorted());
  });
});
