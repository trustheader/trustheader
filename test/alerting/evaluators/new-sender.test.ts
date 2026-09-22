import { describe, expect, it, vi } from "vitest";

import {
  createD1NewSenderProvider,
  createNewSenderEvaluator,
} from "../../../src/alerting/evaluators/new-sender";
import type { AlertRuleRecord } from "../../../src/alerting/repository";

const now = new Date("2026-08-19T12:00:00.000Z");

describe("new-sender evaluator", () => {
  it("fires when a genuinely new source reaches the configured volume floor", async () => {
    const evaluator = createNewSenderEvaluator({
      load: () => Promise.resolve(observation()),
    });

    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      value: 5,
      eventType: "new-sender",
      severity: "warn",
    });
  });

  it("does not fire below the configurable volume floor", async () => {
    const evaluator = createNewSenderEvaluator(
      provider(
        observation({
          messageCount: 4,
          dkimPassMessages: 4,
          spfPassMessages: 4,
        }),
      ),
    );

    expect(await evaluator.evaluate(context())).toBeNull();
  });

  it("does not fire for a source seen before the comparison window", async () => {
    const evaluator = createNewSenderEvaluator(
      provider(observation({ seenBeforeWindow: true, messageCount: 50 })),
    );

    expect(await evaluator.evaluate(context())).toBeNull();
  });

  it("does not fire for an approved source", async () => {
    const evaluator = createNewSenderEvaluator(
      provider(observation({ decision: "approved", messageCount: 50 })),
    );

    expect(await evaluator.evaluate(context())).toBeNull();
  });

  it("does not fire while a source mute is active", async () => {
    const evaluator = createNewSenderEvaluator(
      provider(
        observation({
          mutedUntil: "2026-08-19T12:00:01.000Z",
          messageCount: 50,
        }),
      ),
    );

    expect(await evaluator.evaluate(context())).toBeNull();
  });

  it("fires after a source mute has expired", async () => {
    const evaluator = createNewSenderEvaluator(
      provider(observation({ mutedUntil: now.toISOString() })),
    );

    expect(await evaluator.evaluate(context())).not.toBeNull();
  });

  it("carries enrichment, authentication results and the onboarding link", async () => {
    const evaluator = createNewSenderEvaluator(provider(observation()));

    const signal = await evaluator.evaluate(context());
    const detail: unknown = JSON.parse(signal?.detail ?? "{}");

    expect(signal?.eventKey).toBe("17:example.invalid:new-sender:192.0.2.44");
    expect(detail).toEqual({
      sourceIp: "192.0.2.44",
      messageCount: 5,
      enrichment: {
        ptr: "sender.example.invalid",
        fcrdnsOk: true,
        asn: 64_496,
        asOrg: "Example Network",
        providerKey: null,
        classification: null,
      },
      authentication: {
        dkimPassMessages: 4,
        spfPassMessages: 5,
      },
      reportInclusion: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
        operatorIncludedNotAuthentic:
          "Operator-included reports are review decisions, not authentic receipt verdicts.",
      },
      observationHours: 24,
      previouslyObserved: false,
      onboardingUrl: "/sources/192.0.2.44",
    });
  });

  it("returns no domain signal for the tenant-wide evaluation scope", async () => {
    const load = vi.fn(() => Promise.resolve(observation()));
    const evaluator = createNewSenderEvaluator({ load });

    expect(await evaluator.evaluate(context({}, "tenant-a", null))).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("binds every source, history, decision and prior-alert read to tenant and domain", async () => {
    const first = vi.fn(() => Promise.resolve(null));
    const bind = vi.fn<(...params: unknown[]) => { first: typeof first }>(() => ({
      first,
    }));
    const prepare = vi.fn<(sql: string) => { bind: typeof bind }>(() => ({
      bind,
    }));
    const provider = createD1NewSenderProvider({
      prepare,
    } as unknown as D1Database);

    await provider.load(context({}, "tenant-a", "one.example.invalid"));

    const sql = prepare.mock.calls[0]?.[0] ?? "";
    expect(sql).toContain("row.tenant_id = ?1");
    expect(sql).toContain("report.policy_domain = ?2");
    expect(sql).toContain("prior_row.tenant_id = candidate.tenant_id");
    expect(sql).toContain("prior_report.policy_domain = candidate.policy_domain");
    expect(sql).toContain("decision.tenant_id = candidate.tenant_id");
    expect(sql).toContain("event.tenant_id = candidate.tenant_id");
    expect(bind.mock.calls[0]).toEqual([
      "tenant-a",
      "one.example.invalid",
      "2026-08-18T12:00:00.000Z",
      now.toISOString(),
      5,
      17,
    ]);
  });

  it("rejects a zero-length comparison window instead of silently going quiet", async () => {
    const prepare = vi.fn();
    const provider = createD1NewSenderProvider({
      prepare,
    } as unknown as D1Database);

    await expect(provider.load(context({ comparisonWindowDays: 0 }))).rejects.toThrow(
      "positive integer",
    );
    expect(prepare).not.toHaveBeenCalled();
  });
});

function context(
  config: Partial<AlertRuleRecord["config"]> = {},
  tenantId = "tenant-a",
  policyDomain: string | null = "example.invalid",
) {
  const rule: AlertRuleRecord = {
    ruleId: 17,
    ruleType: "new-sender",
    enabled: true,
    severity: "warn",
    config: {
      configVersion: 1,
      delivery: "digest",
      scope: "all",
      channelIds: ["primary"],
      threshold: 5,
      evaluationIntervalSeconds: 3_600,
      dedupeWindowSeconds: 86_400,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: {},
      ...config,
    },
  };
  return { tenantId, policyDomain, rule, config: rule.config, now };
}

function provider(value: ReturnType<typeof observation>) {
  return { load: () => Promise.resolve(value) };
}

function observation(
  overrides: Partial<{
    sourceIp: string;
    messageCount: number;
    seenBeforeWindow: boolean;
    decision: "unreviewed" | "approved" | "third-party" | "unauthorized";
    mutedUntil: string | null;
    ptr: string | null;
    fcrdnsOk: boolean | null;
    asn: number | null;
    asOrg: string | null;
    providerKey: string | null;
    classification: string | null;
    dkimPassMessages: number;
    spfPassMessages: number;
  }> = {},
) {
  return {
    sourceIp: "192.0.2.44",
    messageCount: 5,
    seenBeforeWindow: false,
    decision: "unreviewed" as const,
    mutedUntil: null,
    ptr: "sender.example.invalid",
    fcrdnsOk: true,
    asn: 64_496,
    asOrg: "Example Network",
    providerKey: null,
    classification: null,
    dkimPassMessages: 4,
    spfPassMessages: 5,
    ...overrides,
  };
}
