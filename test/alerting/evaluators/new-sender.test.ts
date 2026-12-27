import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  createD1NewSenderProvider,
  createNewSenderEvaluator,
} from "../../../src/alerting/evaluators/new-sender";
import type { AlertRuleRecord } from "../../../src/alerting/repository";
import { migratedDatabase } from "../../support/migrated-database";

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
      provider(observation({ decision: "authorized", messageCount: 50 })),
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

  it("emits multiple new senders in one evaluation pass without LIMIT 1 suppression", async () => {
    const capturedSql: string[] = [];
    const all = vi.fn(() =>
      Promise.resolve({
        results: [
          {
            source_ip: "192.0.2.44",
            message_count: 15,
            ptr: "sender-a.example.invalid",
            fcrdns_ok: 1,
            asn: 64_496,
            as_org: "Example Network A",
            provider_key: null,
            classification: null,
            decision: "uncategorized",
            muted_until: null,
            dkim_pass_messages: 15,
            spf_pass_messages: 15,
          },
          {
            source_ip: "192.0.2.45",
            message_count: 8,
            ptr: "sender-b.example.invalid",
            fcrdns_ok: 1,
            asn: 64_497,
            as_org: "Example Network B",
            provider_key: null,
            classification: null,
            decision: "uncategorized",
            muted_until: null,
            dkim_pass_messages: 8,
            spf_pass_messages: 8,
          },
        ],
      }),
    );
    const prepare = vi.fn((sql: string) => {
      capturedSql.push(sql);
      return { bind: () => ({ all, first: () => Promise.resolve(null) }) };
    });
    const evaluator = createNewSenderEvaluator(
      createD1NewSenderProvider({ prepare } as unknown as D1Database),
    );

    const result = await evaluator.evaluate(context());
    expect(result).toMatchObject({
      value: 15,
      eventType: "new-sender",
      eventKey: "17:example.invalid:new-sender:192.0.2.44",
    });
    expect(result?.additionalSignals).toHaveLength(1);
    expect(result?.additionalSignals?.[0]).toMatchObject({
      value: 8,
      eventType: "new-sender",
      eventKey: "17:example.invalid:new-sender:192.0.2.45",
    });
    expect(capturedSql[0]).not.toMatch(/LIMIT\s+1\b/u);
  });

  it("bounds oversized stored message counts in D1 new-sender reads without overflow", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");
      const insertReport = sqlite.prepare(
        `INSERT INTO report (
           id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end,
           r2_key, schema_generation, received_at, record_count,
           authenticity_confidence_score, authenticity_flagged,
           authenticity_excluded_by_default, authenticity_effective_disposition
         ) VALUES (?, 'tenant-a', 'dmarc-aggregate', 'Example Receiver',
           'reports@receiver.example.invalid', ?, 'example.invalid',
           1787097600, 1787184000, ?, 'rfc9990', ?, 2, ?, ?, ?, ?)`,
      );
      insertReport.run(
        1,
        "new-sender-1",
        "raw/new-sender-1.xml",
        "2026-08-19T06:00:00.000Z",
        100,
        0,
        0,
        "include",
      );
      insertReport.run(
        2,
        "new-sender-2",
        "raw/new-sender-2.xml",
        "2026-08-19T07:00:00.000Z",
        100,
        0,
        0,
        "include",
      );
      insertReport.run(
        3,
        "new-sender-3",
        "raw/new-sender-3.xml",
        "2026-08-19T08:00:00.000Z",
        null,
        null,
        null,
        null,
      );
      sqlite
        .prepare(
          `INSERT INTO report_authenticity_override (
             tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
           ) VALUES ('tenant-a', 2, 'override-1', 'include', 'verified by operator', 'operator', '2026-08-19T07:05:00.000Z', 1)`,
        )
        .run();

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', ?, ?, ?, 'none', ?, ?, 'example.invalid')`,
      );
      insertRow.run(1, "192.0.2.44", 9_223_372_036_854_775_807n, "pass", "pass");
      insertRow.run(1, "192.0.2.44", 9_223_372_036_854_775_807n, "pass", "pass");
      insertRow.run(2, "192.0.2.44", 9_223_372_036_854_775_807n, "pass", "fail");
      insertRow.run(2, "192.0.2.44", 9_223_372_036_854_775_807n, "fail", "pass");
      insertRow.run(3, "192.0.2.44", 9_223_372_036_854_775_807n, "fail", "fail");
      insertRow.run(3, "192.0.2.44", 9_223_372_036_854_775_807n, "fail", "fail");
      insertRow.run(1, "192.0.2.45", 12, "pass", "fail");

      const d1Provider = createD1NewSenderProvider(sqliteD1Database(sqlite));
      const evaluator = createNewSenderEvaluator(d1Provider);

      const single = await d1Provider.load(context());
      expect(single).toMatchObject({
        sourceIp: "192.0.2.44",
        messageCount: Number.MAX_SAFE_INTEGER,
        dkimPassMessages: Number.MAX_SAFE_INTEGER,
        spfPassMessages: Number.MAX_SAFE_INTEGER,
        reportInclusionMessageCounts: {
          authenticallyIncluded: Number.MAX_SAFE_INTEGER,
          operatorIncluded: Number.MAX_SAFE_INTEGER,
          unassessed: Number.MAX_SAFE_INTEGER,
        },
      });

      const evaluation = await evaluator.evaluate(context());
      expect(evaluation).toMatchObject({
        value: Number.MAX_SAFE_INTEGER,
        eventKey: "17:example.invalid:new-sender:192.0.2.44",
      });
      expect(evaluation?.additionalSignals).toEqual([
        expect.objectContaining({
          value: 12,
          eventKey: "17:example.invalid:new-sender:192.0.2.45",
        }),
      ]);
      expect(JSON.parse(evaluation?.additionalSignals?.[0]?.detail ?? "{}")).toMatchObject({
        messageCount: 12,
        authentication: {
          dkimPassMessages: 12,
          spfPassMessages: 0,
        },
      });
    } finally {
      sqlite.close();
    }
  });
});

function sqliteD1Database(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null);
        },
        all() {
          return Promise.resolve({
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)),
          });
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function sqliteBindings(values: readonly unknown[]): SQLInputValue[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new Error("test database received a non-SQL binding");
  });
}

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
    decision: "uncategorized" | "authorized" | "forwarder" | "unauthorized";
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
    decision: "uncategorized" as const,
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
