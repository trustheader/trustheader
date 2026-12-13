import { describe, expect, it } from "vitest";
import { parseAlertRuleConfig } from "../../src/alerting/engine";
import {
  INBOUND_ALERT_RULE_DEFAULTS,
  INBOUND_ALERT_RULE_TYPES,
  inboundAlertRuleDefault,
  isInboundAlertRuleType,
} from "../../src/alerting/inbound-rules";

describe("inbound alert rule defaults", () => {
  it("defines exactly the four inbound rules and keeps every one disabled", () => {
    expect(INBOUND_ALERT_RULE_DEFAULTS.map(({ ruleType }) => ruleType)).toEqual(
      INBOUND_ALERT_RULE_TYPES,
    );
    expect(INBOUND_ALERT_RULE_DEFAULTS.every(({ enabled }) => enabled === false)).toBe(true);
    expect(INBOUND_ALERT_RULE_DEFAULTS.every(({ config }) => config.channelIds.length === 0)).toBe(
      true,
    );
  });

  it("uses the existing versioned configuration surface with conservative cadence and dedupe", () => {
    expect(INBOUND_ALERT_RULE_DEFAULTS).toMatchObject([
      {
        ruleType: "inbound-spoof-observed",
        enabled: false,
        config: {
          configVersion: 1,
          delivery: "immediate",
          threshold: 1,
          evaluationIntervalSeconds: 3_600,
          dedupeWindowSeconds: 86_400,
          parameters: { severity: "critical" },
        },
      },
      {
        ruleType: "correspondent-posture-regression",
        enabled: false,
        config: { delivery: "immediate", threshold: 10, parameters: { severity: "critical" } },
      },
      {
        ruleType: "lookalike-correspondent-observed",
        enabled: false,
        config: { delivery: "digest", threshold: 1, parameters: { severity: "warn" } },
      },
      {
        ruleType: "first-contact-surge",
        enabled: false,
        config: { delivery: "digest", threshold: 5, parameters: { severity: "warn" } },
      },
      {
        ruleType: "reply-to-mismatch",
        enabled: false,
        config: { delivery: "immediate", threshold: 1, parameters: { severity: "warn" } },
      },
    ]);

    for (const definition of INBOUND_ALERT_RULE_DEFAULTS) {
      const parsed = parseAlertRuleConfig(
        JSON.stringify(definition.config),
        definition.config.parameters.severity === "critical" ? "critical" : "warn",
      );
      expect(parsed).toEqual(definition.config);
      expect(parsed.scope).toBe("all");
      expect(parsed.suppressions).toEqual([]);
    }
  });

  it("recognises only the closed rule-type set", () => {
    for (const ruleType of INBOUND_ALERT_RULE_TYPES) {
      expect(isInboundAlertRuleType(ruleType)).toBe(true);
      expect(inboundAlertRuleDefault(ruleType).ruleType).toBe(ruleType);
    }
    expect(isInboundAlertRuleType("inbound-spoof")).toBe(false);
    expect(isInboundAlertRuleType("first-contact-surge ")).toBe(false);
  });
});
