import { describe, expect, it, vi } from "vitest";

import { AlertEventDispatcher, type AlertRuleConfigV1 } from "../../../src/alerting/engine";
import type {
  AlertEvaluationStore,
  AlertRuleEvaluationContext,
  AlertRuleEvaluatorV1,
} from "../../../src/alerting/evaluation";
import { AlertEvaluationEngine } from "../../../src/alerting/evaluation";
import {
  createCorrespondentPostureRegressionEvaluator,
  createD1InboundAlertObservationProvider,
  createFirstContactSurgeEvaluator,
  createInboundAlertEvaluators,
  createInboundSpoofEvaluator,
  createLookalikeCorrespondentEvaluator,
  type InboundAlertObservationProvider,
  type InboundAlertPostureObservation,
  type InboundAlertSignalObservation,
} from "../../../src/alerting/evaluators/inbound";
import type { AlertRuleRecord } from "../../../src/alerting/repository";
import { alertRuleDefaultConfig } from "../../../src/alerting/rule-catalogue";
import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";

const NOW = new Date("2026-08-26T12:00:00.000Z");
const DOMAIN = "correspondent.example.invalid";
const INBOUND_ALERT_RULE_DEFAULTS = (
  [
    "inbound-spoof-observed",
    "correspondent-posture-regression",
    "lookalike-correspondent-observed",
    "first-contact-surge",
    "reply-to-mismatch",
  ] as const
).map((ruleType) => ({ ruleType, config: alertRuleDefaultConfig(ruleType, DOMAIN) }));

describe("inbound alert evaluators", () => {
  it("turns each admitted inbound observation into an evidence-linked signal", async () => {
    const provider = fixedProvider({
      signals: {
        "self-spoof": signal("receipt-self", "self-spoof", { failingMethods: ["dmarc"] }),
        lookalike: signal("receipt-lookalike", "lookalike", {
          candidateDomain: "correspondent.example.invalid",
          matches: [{ targetDomain: "monitored.example.invalid", match: "edit-distance" }],
        }),
        "first-contact-surge": signal("receipt-first", "first-contact-surge", {
          firstContactMessages: 8,
          windowHours: 24,
        }),
      },
    });

    const cases: readonly [
      string,
      (input: InboundAlertObservationProvider) => AlertRuleEvaluatorV1,
      string,
      number,
    ][] = [
      ["inbound-spoof-observed", createInboundSpoofEvaluator, "self-spoof", 1],
      ["lookalike-correspondent-observed", createLookalikeCorrespondentEvaluator, "lookalike", 1],
      ["first-contact-surge", createFirstContactSurgeEvaluator, "first-contact-surge", 8],
    ];

    for (const [ruleType, create, expectedKind, expectedValue] of cases) {
      const result = await create(provider).evaluate(context(ruleType));
      expect(result).toMatchObject({
        value: expectedValue,
        eventType: ruleType,
        severity: ruleType === "inbound-spoof-observed" ? "critical" : "warn",
      });
      expect(result?.eventKey).toContain(`${ruleType}:`);
      const detail = JSON.parse(result?.detail ?? "null") as Record<string, unknown>;
      expect(detail.evidence).toMatchObject({ kind: expectedKind });
      expect(detail.evidence).toHaveProperty("signalId");
      expect(detail.signal).not.toHaveProperty("body");
    }
  });

  it("uses the configured surge threshold and refuses an unquantified first-contact signal", async () => {
    const evaluator = createFirstContactSurgeEvaluator(
      fixedProvider({
        signals: {
          "first-contact-surge": signal("receipt-first", "first-contact-surge", {
            firstContactMessages: 4,
          }),
        },
      }),
    );

    await expect(evaluator.evaluate(context("first-contact-surge"))).resolves.toBeNull();

    const unquantified = createFirstContactSurgeEvaluator(
      fixedProvider({
        signals: {
          "first-contact-surge": signal("receipt-unquantified", "first-contact-surge", {
            windowHours: 24,
          }),
        },
      }),
    );
    await expect(unquantified.evaluate(context("first-contact-surge"))).resolves.toBeNull();
  });

  it("fires posture regression only for a comparable score drop and carries posture evidence", async () => {
    const evaluator = createCorrespondentPostureRegressionEvaluator(
      fixedProvider({
        posture: {
          correspondentDomain: DOMAIN,
          assessedAt: "2026-08-26T11:00:00.000Z",
          dmarcRecordValidity: "valid",
          dmarcPolicyStrength: "none",
          mtaStsState: "testing",
          previousScore: 90,
          score: 70,
          regressionDetected: true,
        },
      }),
    );

    const result = await evaluator.evaluate(context("correspondent-posture-regression"));

    expect(result).toMatchObject({
      value: 20,
      eventType: "correspondent-posture-regression",
      severity: "critical",
    });
    expect(result?.eventKey).toContain("2026-08-26T11:00:00.000Z");
    expect(JSON.parse(result?.detail ?? "{}")).toEqual({
      evidence: {
        correspondentDomain: DOMAIN,
        assessedAt: "2026-08-26T11:00:00.000Z",
      },
      previousScore: 90,
      score: 70,
      drop: 20,
      dmarcRecordValidity: "valid",
      dmarcPolicyStrength: "none",
      mtaStsState: "testing",
    });
  });

  it("does not manufacture a posture regression from unavailable scores", async () => {
    const evaluator = createCorrespondentPostureRegressionEvaluator(
      fixedProvider({
        posture: {
          correspondentDomain: DOMAIN,
          assessedAt: "2026-08-26T11:00:00.000Z",
          dmarcRecordValidity: "unavailable",
          dmarcPolicyStrength: "unavailable",
          mtaStsState: "unavailable",
          previousScore: null,
          score: null,
          regressionDetected: false,
        },
      }),
    );

    await expect(
      evaluator.evaluate(context("correspondent-posture-regression")),
    ).resolves.toBeNull();
  });

  it("keeps a rule subject and its evidence in the same domain boundary", async () => {
    const provider = fixedProvider({
      signals: { "self-spoof": signal("receipt-self", "self-spoof", {}) },
    });
    const evaluator = createInboundSpoofEvaluator(provider);

    await expect(
      evaluator.evaluate(
        context("inbound-spoof-observed", { subjectDomain: "other.example.invalid" }),
      ),
    ).rejects.toThrow("rule subject does not match");
    await expect(
      evaluator.evaluate({ ...context("inbound-spoof-observed"), policyDomain: null }),
    ).rejects.toThrow("must be domain-scoped");
  });
});

describe("D1 inbound alert observation provider", () => {
  it("uses tenant-first scoped queries and strips forbidden evidence fields", async () => {
    const captures: QueryCapture[] = [];
    const provider = createD1InboundAlertObservationProvider(
      database(captures, {
        signal: {
          tenant_id: "tenant-a",
          signal_id: "receipt-self",
          kind: "self-spoof",
          subject_correspondent_domain: DOMAIN,
          evidence_json: JSON.stringify({ failingMethods: ["dmarc"], body: "not retained" }),
          observed_at: "2026-08-26T11:00:00.000Z",
        },
        posture: null,
      }),
    );

    await expect(provider.latestSignal("tenant-a", DOMAIN, "self-spoof")).resolves.toEqual({
      signalId: "receipt-self",
      kind: "self-spoof",
      subjectCorrespondentDomain: DOMAIN,
      evidence: { failingMethods: ["dmarc"] },
      observedAt: "2026-08-26T11:00:00.000Z",
    });
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      tenantId: "tenant-a",
      bindings: ["tenant-a", DOMAIN, "self-spoof"],
    });
    expect(captures[0]?.sql).toContain("kind = ?");
  });

  it("rejects a row returned from another tenant instead of exposing it", async () => {
    const provider = createD1InboundAlertObservationProvider(
      database([], {
        signal: {
          tenant_id: "tenant-b",
          signal_id: "receipt-self",
          kind: "self-spoof",
          subject_correspondent_domain: DOMAIN,
          evidence_json: "{}",
          observed_at: "2026-08-26T11:00:00.000Z",
        },
        posture: null,
      }),
    );

    await expect(provider.latestSignal("tenant-a", DOMAIN, "self-spoof")).rejects.toThrow(
      "tenant boundary",
    );
  });

  it("maps and validates a posture row without treating an unavailable score as a drop", async () => {
    const provider = createD1InboundAlertObservationProvider(
      database([], {
        signal: null,
        posture: {
          tenant_id: "tenant-a",
          correspondent_domain: DOMAIN,
          assessed_at: "2026-08-26T11:00:00.000Z",
          dmarc_record_validity: "valid",
          dmarc_policy_strength: "reject",
          mta_sts_state: "enforced",
          score: 100,
          previous_score: null,
          regression_detected: 0,
        },
      }),
    );

    await expect(provider.loadPosture("tenant-a", DOMAIN)).resolves.toEqual({
      correspondentDomain: DOMAIN,
      assessedAt: "2026-08-26T11:00:00.000Z",
      dmarcRecordValidity: "valid",
      dmarcPolicyStrength: "reject",
      mtaStsState: "enforced",
      score: 100,
      previousScore: null,
      regressionDetected: false,
    });
  });

  it("filters tenant posture reads by regression_detected = 1 and returns multi-correspondent batches without LIMIT 1 drops", async () => {
    const captures: QueryCapture[] = [];
    const db: TenantDatabase = {
      prepare(sql: string): TenantStatement {
        let bindings: readonly unknown[] = [];
        const statement: TenantStatement = {
          bind(...values: unknown[]) {
            bindings = values;
            return statement;
          },
          first: async () => {
            captures.push({ sql, tenantId: bindings[0], bindings });
            return null;
          },
          all: async () => {
            captures.push({ sql, tenantId: bindings[0], bindings });
            if (sql.includes("inbound-alert:posture")) {
              return {
                results: [
                  {
                    tenant_id: "tenant-a",
                    correspondent_domain: "alpha.example.invalid",
                    assessed_at: "2026-08-26T11:30:00.000Z",
                    dmarc_record_validity: "valid",
                    dmarc_policy_strength: "none",
                    mta_sts_state: "testing",
                    score: 65,
                    previous_score: 90,
                    regression_detected: 1,
                  },
                  {
                    tenant_id: "tenant-a",
                    correspondent_domain: "beta.example.invalid",
                    assessed_at: "2026-08-26T11:00:00.000Z",
                    dmarc_record_validity: "valid",
                    dmarc_policy_strength: "none",
                    mta_sts_state: "none",
                    score: 50,
                    previous_score: 85,
                    regression_detected: 1,
                  },
                ],
              };
            }
            return {
              results: [
                {
                  tenant_id: "tenant-a",
                  signal_id: "lookalike-1",
                  kind: "lookalike",
                  subject_correspondent_domain: "alpha-lookalike.example.invalid",
                  evidence_json: JSON.stringify({ matches: ["monitored.example.invalid"] }),
                  observed_at: "2026-08-26T11:30:00.000Z",
                },
                {
                  tenant_id: "tenant-a",
                  signal_id: "lookalike-2",
                  kind: "lookalike",
                  subject_correspondent_domain: "beta-lookalike.example.invalid",
                  evidence_json: JSON.stringify({ matches: ["monitored.example.invalid"] }),
                  observed_at: "2026-08-26T11:25:00.000Z",
                },
              ],
            };
          },
          run: async () => ({}),
        };
        return statement;
      },
    };
    const provider = createD1InboundAlertObservationProvider(db);

    await provider.loadPosture("tenant-a", null);
    expect(captures[0]?.sql).toMatch(/regression_detected\s*=\s*1/u);

    const postureResult = await createCorrespondentPostureRegressionEvaluator(provider).evaluate(
      context("correspondent-posture-regression"),
    );
    expect(postureResult).toMatchObject({
      value: 25,
      eventType: "correspondent-posture-regression",
    });
    expect(postureResult?.additionalSignals).toHaveLength(1);
    expect(postureResult?.additionalSignals?.[0]).toMatchObject({
      value: 35,
      eventType: "correspondent-posture-regression",
    });
    expect(postureResult?.additionalSignals?.[0]?.eventKey).toContain("beta.example.invalid");

    const lookalikeResult = await createLookalikeCorrespondentEvaluator(provider).evaluate(
      context("lookalike-correspondent-observed"),
    );
    expect(lookalikeResult?.eventKey).toContain("lookalike-1");
    expect(lookalikeResult?.additionalSignals).toHaveLength(1);
    expect(lookalikeResult?.additionalSignals?.[0]?.eventKey).toContain("lookalike-2");

    // Verify neither batch query uses LIMIT 1.
    const batchQueries = captures.slice(1);
    expect(batchQueries).toHaveLength(2);
    for (const query of batchQueries) {
      expect(query.sql).not.toMatch(/LIMIT\s+1\b/u);
    }
  });
});

describe("inbound alert local harness", () => {
  it("keeps absent observations non-firing and out-of-scope work skipped", async () => {
    const provider = fixedProvider({});
    const noObservationResults = await Promise.all(
      createInboundAlertEvaluators(provider).map((evaluator) =>
        evaluator.evaluate(context(evaluator.ruleType)),
      ),
    );

    expect(noObservationResults).toEqual([null, null, null, null, null]);

    const rules = INBOUND_ALERT_RULE_DEFAULTS.map((definition, index) => {
      const domainScoped = definition.ruleType === "inbound-spoof-observed";
      const config: AlertRuleConfigV1 = {
        ...definition.config,
        scope: domainScoped ? [DOMAIN] : "all",
        channelIds: ["local-channel"],
        evaluationIntervalSeconds: 0,
      };
      return {
        ruleId: index + 1,
        ruleType: definition.ruleType,
        subjectDomain: domainScoped ? DOMAIN : null,
        enabled: true,
        severity: config.parameters.severity === "critical" ? "critical" : "warn",
        config,
      } satisfies AlertRuleRecord;
    });
    const markEvaluated = vi.fn(async () => undefined);
    const dispatch = vi.fn(async () => ({ state: "delivered" as const, delivered: 1 }));
    const engine = new AlertEvaluationEngine({
      store: {
        listRules: async () => rules,
        lastEvaluatedAt: async () => null,
        markEvaluated,
      },
      dispatcher: { dispatch },
      evaluators: createInboundAlertEvaluators(provider),
      now: () => NOW,
    });

    const result = await engine.evaluate({
      tenantId: "tenant-a",
      policyDomains: [null],
      deadlineAt: NOW.getTime() + 60_000,
    });

    expect(result).toMatchObject({
      evaluated: 4,
      skipped: 1,
      suppressed: 0,
      dispatched: 0,
      errors: [],
    });
    expect(markEvaluated).toHaveBeenCalledTimes(4);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("proves signal to event to dedupe decision to channel delivery", async () => {
    const provider = fixedProvider({
      signals: {
        "self-spoof": signal("receipt-self", "self-spoof", { failingMethods: ["dmarc"] }),
        "reply-to-mismatch": signal("receipt-reply", "reply-to-mismatch", {
          replyToDomain: "reply.invalid",
        }),
        lookalike: signal("receipt-lookalike", "lookalike", {
          matches: ["monitored.example.invalid"],
        }),
        "first-contact-surge": signal("receipt-first", "first-contact-surge", {
          firstContactMessages: 8,
        }),
      },
      posture: {
        correspondentDomain: DOMAIN,
        assessedAt: "2026-08-26T11:00:00.000Z",
        dmarcRecordValidity: "valid",
        dmarcPolicyStrength: "none",
        mtaStsState: "testing",
        previousScore: 90,
        score: 70,
        regressionDetected: true,
      },
    });
    const rules = INBOUND_ALERT_RULE_DEFAULTS.map((definition, index) => {
      const domainScoped = definition.ruleType === "inbound-spoof-observed";
      const config: AlertRuleConfigV1 = {
        ...definition.config,
        scope: domainScoped ? [DOMAIN] : "all",
        channelIds: ["local-channel"],
        delivery: "immediate",
        evaluationIntervalSeconds: 0,
      };
      return {
        ruleId: index + 1,
        ruleType: definition.ruleType,
        subjectDomain: domainScoped ? DOMAIN : null,
        enabled: true,
        severity: config.parameters.severity === "critical" ? "critical" : "warn",
        config,
      } satisfies AlertRuleRecord;
    });
    const evaluationTimes = new Map<string, string>();
    const evaluationStore: AlertEvaluationStore = {
      listRules: async () => rules,
      lastEvaluatedAt: async (tenantId, ruleId, policyDomain) =>
        evaluationTimes.get(`${tenantId}:${String(ruleId)}:${policyDomain ?? "tenant"}`) ?? null,
      markEvaluated: async (tenantId, ruleId, policyDomain, evaluatedAt) => {
        evaluationTimes.set(
          `${tenantId}:${String(ruleId)}:${policyDomain ?? "tenant"}`,
          evaluatedAt,
        );
      },
    };
    const claims = new Set<string>();
    const createdEvents: unknown[] = [];
    const attempts: unknown[] = [];
    const delivered: string[] = [];
    let nextEventId = 1;
    let nextAttemptId = 1;
    const dispatcher = new AlertEventDispatcher({
      coordinator: {
        claimEvent: async (key) => {
          if (claims.has(key))
            return { claimed: false, claimToken: null, suppressedUntil: NOW.getTime() };
          claims.add(key);
          return { claimed: true, claimToken: `claim-${key}`, suppressedUntil: null };
        },
        deferEvent: async () => undefined,
        confirmEvent: async () => true,
        releaseClaim: async () => true,
        scheduleNextRun: async () => undefined,
      },
      store: {
        createImmediateEvent: async (_tenantId, event) => {
          createdEvents.push(event);
          return { eventId: nextEventId++ };
        },
        createEvent: async (_tenantId, event) => {
          createdEvents.push(event);
          return { eventId: nextEventId++ };
        },
        createDigestedEvent: async (_tenantId, event) => {
          createdEvents.push(event);
          return { eventId: nextEventId++ };
        },
        appendAttempt: async (_tenantId, attempt) => {
          attempts.push(attempt);
          return { ...attempt, attemptId: `attempt-${nextAttemptId++}` };
        },
        setEventDeliveryState: async () => undefined,
      },
      delivery: {
        deliver: async (channelId, event, identity) => {
          delivered.push(`${channelId}:${event.eventType}:${String(identity.eventId)}`);
          return { outcome: "delivered", statusCode: 204, detail: null };
        },
      },
      now: () => NOW,
      id: () => `attempt-id-${nextAttemptId++}`,
    });
    const engine = new AlertEvaluationEngine({
      store: evaluationStore,
      dispatcher,
      evaluators: createInboundAlertEvaluators(provider),
      now: () => NOW,
    });

    const first = await engine.evaluate({
      tenantId: "tenant-a",
      policyDomains: [DOMAIN, null],
      deadlineAt: NOW.getTime() + 60_000,
    });
    const second = await engine.evaluate({
      tenantId: "tenant-a",
      policyDomains: [DOMAIN, null],
      deadlineAt: NOW.getTime() + 60_000,
    });

    expect(first).toMatchObject({ evaluated: 5, dispatched: 5, errors: [] });
    expect(second).toMatchObject({ evaluated: 5, dispatched: 0, errors: [] });
    expect(createdEvents).toHaveLength(5);
    expect(attempts).toHaveLength(5);
    expect(delivered).toHaveLength(5);
    expect(
      (createdEvents as Array<{ detail: string | null }>).every((event) => event.detail !== null),
    ).toBe(true);
  });
});

function context(
  ruleType: string,
  overrides: Partial<AlertRuleRecord> & Partial<AlertRuleConfigV1> = {},
): AlertRuleEvaluationContext {
  const definition = INBOUND_ALERT_RULE_DEFAULTS.find(
    (candidate) => candidate.ruleType === ruleType,
  );
  if (definition === undefined) throw new Error(`missing test definition for ${ruleType}`);
  const domainScoped = ruleType === "inbound-spoof-observed";
  const { subjectDomain, ...configOverrides } = overrides;
  const config: AlertRuleConfigV1 = {
    ...definition.config,
    scope: domainScoped ? [DOMAIN] : "all",
    channelIds: ["local-channel"],
    ...configOverrides,
  };
  return {
    tenantId: "tenant-a",
    policyDomain: domainScoped ? DOMAIN : null,
    now: NOW,
    config,
    rule: {
      ruleId: 17,
      ruleType,
      subjectDomain: subjectDomain === undefined ? (domainScoped ? DOMAIN : null) : subjectDomain,
      enabled: true,
      severity: config.parameters.severity === "critical" ? "critical" : "warn",
      config,
    },
  };
}

function signal(
  signalId: string,
  kind: InboundAlertSignalObservation["kind"],
  evidence: Readonly<Record<string, unknown>>,
): InboundAlertSignalObservation {
  return {
    signalId,
    kind,
    subjectCorrespondentDomain: DOMAIN,
    evidence,
    observedAt: "2026-08-26T11:00:00.000Z",
  };
}

function fixedProvider(input: {
  readonly signals?: Partial<
    Record<InboundAlertSignalObservation["kind"], InboundAlertSignalObservation>
  >;
  readonly posture?: InboundAlertPostureObservation;
}): InboundAlertObservationProvider {
  return {
    latestSignal: vi.fn<InboundAlertObservationProvider["latestSignal"]>(
      async (_tenantId, _domain, kind) => input.signals?.[kind] ?? null,
    ),
    loadPosture: vi.fn<InboundAlertObservationProvider["loadPosture"]>(
      async () => input.posture ?? null,
    ),
  };
}

interface QueryCapture {
  readonly sql: string;
  readonly tenantId: unknown;
  readonly bindings: readonly unknown[];
}

function database(
  captures: QueryCapture[],
  rows: {
    readonly signal: Record<string, unknown> | null;
    readonly posture: Record<string, unknown> | null;
  },
): TenantDatabase {
  return {
    prepare(sql: string): TenantStatement {
      let bindings: readonly unknown[] = [];
      const statement: TenantStatement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first: async () => {
          captures.push({ sql, tenantId: bindings[0], bindings });
          return sql.includes("inbound-alert:signal") ? rows.signal : rows.posture;
        },
        all: async () => ({ results: [] }),
        run: async () => ({}),
      };
      return statement;
    },
  };
}
