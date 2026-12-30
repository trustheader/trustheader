import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  createD1FailureSpikeProvider,
  createFailureSpikeEvaluator,
} from "../../../src/alerting/evaluators/failure-spike";
import type { AlertRuleRecord } from "../../../src/alerting/repository";
import type { TenantDatabase } from "../../../src/data/tenant";
import { migratedDatabase } from "../../support/migrated-database";

const now = new Date("2026-08-19T12:00:00.000Z");

describe("failure-spike evaluator", () => {
  it("registers under the persisted alert rule type", () => {
    const evaluator = createFailureSpikeEvaluator({
      load: () =>
        Promise.resolve({
          baseline: [],
          comparison: null,
          tlsFailures: [],
          responsibleSources: [],
        }),
    });

    expect(evaluator.ruleType).toBe("failure-spike-delivery-health");
  });
  it("alerts on an authentication failure spike and names its sources", async () => {
    const evaluator = createFailureSpikeEvaluator({
      load: () =>
        Promise.resolve({
          baseline: Array.from({ length: 14 }, () => ({
            failedMessages: 10,
            evaluatedMessages: 1_000,
          })),
          comparison: { failedMessages: 200, evaluatedMessages: 1_000 },
          tlsFailures: [],
          responsibleSources: ["192.0.2.10"],
        }),
    });

    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      value: 19,
      eventType: "authentication-failure-spike",
      severity: "warn",
    });
    expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
      responsibleSources: ["192.0.2.10"],
    });
  });

  it("counts mixed days but not unknown-only days towards the baseline minimum and discloses all volume", async () => {
    const sqlite = migratedDatabase();
    try {
      seedDmarcFailureSpike(sqlite, "tenant-a", "example.invalid", now);
      // The latest six days are unknown. Day seven has 990 passes and 10 unknowns.
      sqlite.exec(`UPDATE dmarc_row SET dkim_evaluated = 'temperror', spf_evaluated = 'fail'
        WHERE report_id BETWEEN 1 AND 6 OR (report_id = 7 AND source_ip = '192.0.2.10')`);
      const evaluator = createFailureSpikeEvaluator(
        createD1FailureSpikeProvider(sqliteTenantDatabase(sqlite)),
      );
      expect(await evaluator.evaluate(context({ baselineWindowDays: 7 }))).toBeNull();
      expect(await evaluator.evaluate(context({ baselineWindowDays: 12 }))).toBeNull();
      const signal = await evaluator.evaluate(context({ baselineWindowDays: 13 }));
      expect(signal?.eventType).toBe("authentication-failure-spike");
      expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
        baselineDays: 7,
        reportInclusion: { unassessed: 14_000 },
      });
    } finally {
      sqlite.close();
    }
  });

  it("does not alert during baseline warm-up", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 6 }, () => ({
        failedMessages: 10,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 300, evaluatedMessages: 1_000 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("does not alert on low-volume statistical noise", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 0,
        evaluatedMessages: 5,
      })),
      comparison: { failedMessages: 3, evaluatedMessages: 5 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("adapts to a sustained higher normal failure rate", async () => {
    const evaluator = evaluatorFor({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 100,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 120, evaluatedMessages: 1_000 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.10"],
    });

    await expect(evaluator.evaluate(context())).resolves.toBeNull();
  });

  it("treats a reported certificate expiry as critical", async () => {
    const evaluator = evaluatorFor({
      baseline: [],
      comparison: null,
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 2,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: [],
    });

    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      eventType: "tls-certificate-expired",
      severity: "critical",
    });
    expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
      resultTypes: ["certificate-expired"],
      mxHosts: ["mx.example.invalid"],
    });
  });

  it("alerts with warning severity for other registered TLS failures", async () => {
    const evaluator = evaluatorFor({
      baseline: [],
      comparison: null,
      tlsFailures: [
        {
          resultType: "starttls-not-supported",
          failedSessions: 3,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: [],
    });

    await expect(evaluator.evaluate(context())).resolves.toMatchObject({
      value: 3,
      eventType: "tls-delivery-failure",
      severity: "warn",
    });
  });

  it("keeps tenant and domain predicates on every D1 read", async () => {
    const queries: { sql: string; values: readonly unknown[] }[] = [];
    const resultSets: unknown[][] = [
      [
        {
          tenant_id: "tenant-a",
          bucket_day: "2026-08-01",
          failed_messages: 1,
          evaluated_messages: 100,
        },
      ],
      [
        {
          tenant_id: "tenant-a",
          bucket_day: "2026-08-19",
          failed_messages: 20,
          evaluated_messages: 100,
        },
      ],
      [{ tenant_id: "tenant-a", source_ip: "192.0.2.10" }],
      [
        {
          tenant_id: "tenant-a",
          result_type: "certificate-expired",
          failed_sessions: 2,
        },
      ],
      [
        {
          tenant_id: "tenant-a",
          receiving_mx_hostname: "mx.example.invalid",
          failed_sessions: 2,
        },
      ],
      [{ tenant_id: "tenant-a", reporting_senders: 2 }],
    ];
    const database = fakeDatabase(queries, resultSets);

    const input = await createD1FailureSpikeProvider(database).load("tenant-a", "example.invalid", {
      baselineStart: new Date("2026-08-01T00:00:00.000Z"),
      comparisonStart: new Date("2026-08-19T00:00:00.000Z"),
      comparisonEnd: new Date("2026-08-20T00:00:00.000Z"),
    });

    expect(queries).toHaveLength(6);
    for (const query of queries) {
      expect(query.sql).toMatch(/tenant_id\s*=\s*\?/i);
      expect(query.sql).toMatch(/policy_domain\s*=\s*\?/i);
      expect(query.values.slice(0, 2)).toEqual(["tenant-a", "example.invalid"]);
    }
    expect(queries[5]?.sql).toMatch(/INNER JOIN tlsrpt_failure/iu);
    expect(queries[5]?.sql).toMatch(/failed_session_count\s*>\s*0/iu);
    expect(input).toEqual({
      baseline: [
        {
          failedMessages: 1,
          evaluatedMessages: 100,
          authenticallyIncludedMessages: 0,
          operatorIncludedMessages: 0,
          unassessedMessages: 0,
        },
      ],
      comparison: { failedMessages: 20, evaluatedMessages: 100 },
      responsibleSources: ["192.0.2.10"],
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 2,
          mxHost: null,
        },
      ],
      tlsMxHosts: ["mx.example.invalid"],
      tlsReportingSenders: 2,
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: 0,
      },
    });
  });

  it("rejects a D1 row from another tenant", async () => {
    const database = fakeDatabase(
      [],
      [
        [
          {
            tenant_id: "tenant-b",
            bucket_day: "2026-08-01",
            failed_messages: 1,
            evaluated_messages: 100,
          },
        ],
        [],
        [],
        [],
      ],
    );

    await expect(
      createD1FailureSpikeProvider(database).load("tenant-a", "example.invalid", {
        baselineStart: new Date("2026-08-01T00:00:00.000Z"),
        comparisonStart: new Date("2026-08-19T00:00:00.000Z"),
        comparisonEnd: new Date("2026-08-20T00:00:00.000Z"),
      }),
    ).rejects.toThrow("crossed its tenant boundary");
  });

  it.each([
    { dkim: "pass", spf: "pass", failed: 0, evaluated: 1000, sources: [] },
    { dkim: "none", spf: "softfail", failed: 0, evaluated: 0, sources: [] },
    { dkim: "fAiL", spf: "FAIL", failed: 1000, evaluated: 1000, sources: ["192.0.2.11"] },
    { dkim: "unknown", spf: "PaSs", failed: 0, evaluated: 1000, sources: [] },
  ])(
    "counts $dkim/$spf alongside unknown alignment without blaming the unknown source",
    async ({ dkim, spf, failed, evaluated, sources }) => {
      const sqlite = migratedDatabase();
      try {
        seedDmarcFailureSpike(sqlite, "tenant-a", "example.invalid", now);
        sqlite.exec(
          "UPDATE dmarc_row SET count = 1000, dkim_evaluated = 'temperror' WHERE id = 100",
        );
        sqlite
          .prepare(
            "UPDATE dmarc_row SET count = 1000, dkim_evaluated = ?, spf_evaluated = ? WHERE id = 101",
          )
          .run(dkim, spf);
        const result = await createD1FailureSpikeProvider(sqliteTenantDatabase(sqlite)).load(
          "tenant-a",
          "example.invalid",
          {
            baselineStart: new Date("2026-08-01T00:00:00.000Z"),
            comparisonStart: new Date(now.getTime() - 86_400_000),
            comparisonEnd: now,
          },
        );
        expect(result).toMatchObject({
          comparison: { failedMessages: failed, evaluatedMessages: evaluated },
          responsibleSources: sources,
          reportInclusionMessageCounts: { unassessed: 16_000 },
        });
      } finally {
        sqlite.close();
      }
    },
  );

  it("evaluates DMARC and TLS signals with bounded MX hosts when TLS-RPT MX cardinality exceeds 5,000", async () => {
    const sqlite = migratedDatabase();
    try {
      seedDmarcFailureSpike(sqlite, "tenant-a", "example.invalid", now);

      const comparisonPeriodEnd = Math.floor(now.getTime() / 1_000) - 3_600;
      sqlite
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email,
             external_report_id, policy_domain, period_start, period_end,
             r2_key, schema_generation, received_at, record_count
           ) VALUES (?, ?, 'tlsrpt', ?, ?, ?, ?, ?, ?, ?, 'rfc8460', ?, ?)`,
        )
        .run(
          100,
          "tenant-a",
          "Reporter",
          "reports@reporter.example.invalid",
          "tls-high-cardinality",
          "example.invalid",
          comparisonPeriodEnd - 3_600,
          comparisonPeriodEnd,
          "raw/tls-high-cardinality.json",
          now.toISOString(),
          5_005,
        );
      sqlite
        .prepare(
          `INSERT INTO tlsrpt_policy (
             id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
           ) VALUES (?, ?, ?, 'sts', ?, NULL, 0, ?)`,
        )
        .run(100, "tenant-a", 100, "example.invalid", 5_099);

      const insertFailure = sqlite.prepare(
        `INSERT INTO tlsrpt_failure (
           tenant_id, tlsrpt_policy_id, result_type, receiving_mx_hostname, failed_session_count
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      sqlite.exec("BEGIN");
      try {
        for (let index = 0; index < 5_005; index += 1) {
          const sessions = index < 2 ? 50 - index : 1;
          insertFailure.run(
            "tenant-a",
            100,
            "validation-failure",
            `mx-${String(index).padStart(4, "0")}.example.invalid`,
            sessions,
          );
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }

      const evaluator = createFailureSpikeEvaluator(
        createD1FailureSpikeProvider(sqliteTenantDatabase(sqlite)),
      );
      const signal = await evaluator.evaluate(context());

      expect(signal).toMatchObject({
        eventType: "authentication-failure-spike",
        severity: "warn",
        additionalSignal: {
          eventType: "tls-delivery-failure",
          severity: "warn",
          value: 5_102,
        },
      });
      const tlsDetail = JSON.parse(signal?.additionalSignal?.detail ?? "{}") as {
        resultTypes?: string[];
        mxHosts?: string[];
        mxHostsTruncated?: boolean;
        failedSessions?: number;
      };
      expect(tlsDetail.resultTypes).toEqual(["validation-failure"]);
      expect(tlsDetail.failedSessions).toBe(5_102);
      expect(tlsDetail.mxHosts).toHaveLength(100);
      expect(tlsDetail.mxHosts?.slice(0, 2)).toEqual([
        "mx-0000.example.invalid",
        "mx-0001.example.invalid",
      ]);
      expect(tlsDetail.mxHostsTruncated).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("saturates oversized session and message sums instead of throwing", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");

      const comparisonPeriodEnd = Math.floor(now.getTime() / 1_000) - 3_600;
      sqlite
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email,
             external_report_id, policy_domain, period_start, period_end,
             r2_key, schema_generation, received_at, record_count
           ) VALUES (?, ?, 'tlsrpt', ?, ?, ?, ?, ?, ?, ?, 'rfc8460', ?, ?)`,
        )
        .run(
          200,
          "tenant-a",
          "Reporter",
          "reports@reporter.example.invalid",
          "tls-overflow",
          "example.invalid",
          comparisonPeriodEnd - 3_600,
          comparisonPeriodEnd,
          "raw/tls-overflow.json",
          now.toISOString(),
          2,
        );
      sqlite
        .prepare(
          `INSERT INTO tlsrpt_policy (
             id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
           ) VALUES (?, ?, ?, 'sts', ?, NULL, 0, ?)`,
        )
        .run(200, "tenant-a", 200, "example.invalid", Number.MAX_SAFE_INTEGER);

      const insertFailure = sqlite.prepare(
        `INSERT INTO tlsrpt_failure (
           tenant_id, tlsrpt_policy_id, result_type, receiving_mx_hostname, failed_session_count
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      // Sum exceeds 2^63 - 1 and Number.MAX_SAFE_INTEGER.
      insertFailure.run(
        "tenant-a",
        200,
        "starttls-not-supported",
        "mx-a.example.invalid",
        9_223_372_036_854_775_807n,
      );
      insertFailure.run(
        "tenant-a",
        200,
        "starttls-not-supported",
        "mx-b.example.invalid",
        9_223_372_036_854_775_807n,
      );

      const evaluator = createFailureSpikeEvaluator(
        createD1FailureSpikeProvider(sqliteTenantDatabase(sqlite)),
      );
      const signal = await evaluator.evaluate(context());

      expect(signal).toMatchObject({
        eventType: "tls-delivery-failure",
        severity: "warn",
        value: Number.MAX_SAFE_INTEGER,
      });
      expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
        failedSessions: Number.MAX_SAFE_INTEGER,
        mxHosts: ["mx-a.example.invalid", "mx-b.example.invalid"],
      });
    } finally {
      sqlite.close();
    }
  });

  it("isolates unexpected TLS query failures so DMARC failure-spike signals still emit", async () => {
    const sqlite = migratedDatabase();
    try {
      seedDmarcFailureSpike(sqlite, "tenant-a", "example.invalid", now);
      const baseDb = sqliteTenantDatabase(sqlite);
      const tlsFailingDb: TenantDatabase = {
        prepare(sql) {
          const statement = baseDb.prepare(sql);
          if (sql.includes("tlsrpt_failure")) {
            return {
              bind() {
                return this;
              },
              first: () => Promise.reject(new Error("simulated D1 TLS read failure")),
              all: () => Promise.reject(new Error("simulated D1 TLS read failure")),
              run: () => Promise.reject(new Error("simulated D1 TLS read failure")),
            };
          }
          return statement;
        },
      };

      const evaluator = createFailureSpikeEvaluator(createD1FailureSpikeProvider(tlsFailingDb));
      const signal = await evaluator.evaluate(context());

      expect(signal).toMatchObject({
        eventType: "authentication-failure-spike",
        severity: "warn",
        value: 19,
      });
      expect(signal?.additionalSignal).toBeUndefined();
      expect(JSON.parse(signal?.detail ?? "{}")).toMatchObject({
        responsibleSources: ["192.0.2.10"],
        tlsEvaluationUnavailable: true,
      });
    } finally {
      sqlite.close();
    }
  });

  it("still rejects a cross-tenant row in a TLS query", async () => {
    const database = fakeDatabase(
      [],
      [
        [],
        [],
        [],
        [
          {
            tenant_id: "tenant-b",
            result_type: "validation-failure",
            failed_sessions: 3,
          },
        ],
      ],
    );

    await expect(
      createD1FailureSpikeProvider(database).load("tenant-a", "example.invalid", {
        baselineStart: new Date("2026-08-01T00:00:00.000Z"),
        comparisonStart: new Date("2026-08-19T00:00:00.000Z"),
        comparisonEnd: new Date("2026-08-20T00:00:00.000Z"),
      }),
    ).rejects.toThrow("crossed its tenant boundary");
  });

  it("ignores unregistered result types and prioritizes certificate-expired MX hosts", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");

      const comparisonPeriodEnd = Math.floor(now.getTime() / 1_000) - 3_600;
      sqlite
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email,
             external_report_id, policy_domain, period_start, period_end,
             r2_key, schema_generation, received_at, record_count
           ) VALUES (?, ?, 'tlsrpt', ?, ?, ?, ?, ?, ?, ?, 'rfc8460', ?, ?)`,
        )
        .run(
          300,
          "tenant-a",
          "Reporter",
          "reports@reporter.example.invalid",
          "tls-mixed",
          "example.invalid",
          comparisonPeriodEnd - 3_600,
          comparisonPeriodEnd,
          "raw/tls-mixed.json",
          now.toISOString(),
          150,
        );
      sqlite
        .prepare(
          `INSERT INTO tlsrpt_policy (
             id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
           ) VALUES (?, ?, ?, 'sts', ?, NULL, 0, 150)`,
        )
        .run(300, "tenant-a", 300, "example.invalid");

      const insertFailure = sqlite.prepare(
        `INSERT INTO tlsrpt_failure (
           tenant_id, tlsrpt_policy_id, result_type, receiving_mx_hostname, failed_session_count
         ) VALUES (?, ?, ?, ?, ?)`,
      );
      sqlite.exec("BEGIN");
      try {
        for (let index = 0; index < 150; index += 1) {
          insertFailure.run(
            "tenant-a",
            300,
            "validation-failure",
            `other-${String(index).padStart(3, "0")}.example.invalid`,
            10,
          );
          insertFailure.run(
            "tenant-a",
            300,
            `custom-unknown-${String(index)}`,
            `unknown-${String(index)}.example.invalid`,
            10,
          );
        }
        insertFailure.run("tenant-a", 300, "certificate-expired", "expired-mx.example.invalid", 2);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }

      const evaluator = createFailureSpikeEvaluator(
        createD1FailureSpikeProvider(sqliteTenantDatabase(sqlite)),
      );
      const signal = await evaluator.evaluate(context());

      expect(signal).toMatchObject({
        eventType: "tls-certificate-expired",
        severity: "critical",
        value: 2,
      });
      const detail = JSON.parse(signal?.detail ?? "{}") as {
        resultTypes?: string[];
        mxHosts?: string[];
        mxHostsTruncated?: boolean;
        failedSessions?: number;
      };
      expect(detail.resultTypes).toEqual(["certificate-expired"]);
      expect(detail.mxHosts).toEqual(["expired-mx.example.invalid"]);
      expect(detail.mxHostsTruncated).toBeUndefined();
      expect(detail.failedSessions).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it("caps rate query rows over 5,000 without throwing", async () => {
    const oversizedBaseline = Array.from({ length: 5_001 }, (_, index) => ({
      tenant_id: "tenant-a",
      bucket_day: `day-${String(index)}`,
      failed_messages: 10,
      evaluated_messages: 1_000,
    }));
    const database = fakeDatabase(
      [],
      [
        oversizedBaseline,
        [
          {
            tenant_id: "tenant-a",
            bucket_day: "2026-08-19",
            failed_messages: 200,
            evaluated_messages: 1_000,
          },
        ],
        [{ tenant_id: "tenant-a", source_ip: "192.0.2.10" }],
        [],
        [],
        [],
      ],
    );

    const evaluator = createFailureSpikeEvaluator(createD1FailureSpikeProvider(database));
    const signal = await evaluator.evaluate(context());

    expect(signal).toMatchObject({
      eventType: "authentication-failure-spike",
      severity: "warn",
      value: 19,
    });
  });

  it("preserves failure-rate ratios when oversized comparison totals exceed MAX_SAFE_INTEGER", async () => {
    const database = fakeDatabase(
      [],
      [
        Array.from({ length: 14 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 1).padStart(2, "0")}`,
          failed_messages: 2e15,
          evaluated_messages: 4e15,
        })),
        Array.from({ length: 3 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 17).padStart(2, "0")}`,
          failed_messages: 2e15,
          evaluated_messages: 4e15,
        })),
        [],
        [],
        [],
        [],
      ],
    );

    const evaluator = createFailureSpikeEvaluator(createD1FailureSpikeProvider(database));
    await expect(evaluator.evaluate(context({ comparisonWindowDays: 3 }))).resolves.toBeNull();
  });

  it("preserves real authentication spikes and weighted baselines above MAX_SAFE_INTEGER", async () => {
    const spikeDb = fakeDatabase(
      [],
      [
        Array.from({ length: 14 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 1).padStart(2, "0")}`,
          failed_messages: 1e15,
          evaluated_messages: 4e15,
        })),
        Array.from({ length: 3 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 17).padStart(2, "0")}`,
          failed_messages: 2e15,
          evaluated_messages: 4e15,
        })),
        [{ tenant_id: "tenant-a", source_ip: "192.0.2.10" }],
        [],
        [],
        [],
      ],
    );

    const spikeSignal = await createFailureSpikeEvaluator(
      createD1FailureSpikeProvider(spikeDb),
    ).evaluate(context({ comparisonWindowDays: 3 }));

    expect(spikeSignal).toMatchObject({
      eventType: "authentication-failure-spike",
      severity: "warn",
      value: 25,
    });
    expect(JSON.parse(spikeSignal?.detail ?? "{}")).toMatchObject({
      baselineFailurePercent: 25,
      comparisonFailurePercent: 50,
    });

    const weightedSteadyDb = fakeDatabase(
      [],
      [
        Array.from({ length: 14 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 1).padStart(2, "0")}`,
          failed_messages: index < 7 ? 0 : 4e15,
          evaluated_messages: 4e15,
        })),
        Array.from({ length: 3 }, (_, index) => ({
          tenant_id: "tenant-a",
          bucket_day: `2026-08-${String(index + 17).padStart(2, "0")}`,
          failed_messages: 2e15,
          evaluated_messages: 4e15,
        })),
        [],
        [],
        [],
        [],
      ],
    );

    await expect(
      createFailureSpikeEvaluator(createD1FailureSpikeProvider(weightedSteadyDb)).evaluate(
        context({ comparisonWindowDays: 3 }),
      ),
    ).resolves.toBeNull();
  });
});

function evaluatorFor(
  input: Awaited<ReturnType<Parameters<typeof createFailureSpikeEvaluator>[0]["load"]>>,
) {
  return createFailureSpikeEvaluator({ load: () => Promise.resolve(input) });
}

function fakeDatabase(
  queries: { sql: string; values: readonly unknown[] }[],
  resultSets: unknown[][],
): TenantDatabase {
  return {
    prepare(sql) {
      let values: readonly unknown[] = [];
      return {
        bind(...bound: unknown[]) {
          values = bound;
          return this;
        },
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({}),
        all() {
          queries.push({ sql, values });
          return Promise.resolve({ results: resultSets.shift() ?? [] });
        },
      };
    },
  };
}

function context(
  config: Partial<AlertRuleRecord["config"]> = {},
  tenantId = "tenant-a",
  policyDomain: string | null = "example.invalid",
) {
  const rule: AlertRuleRecord = {
    ruleId: 1,
    ruleType: "failure-spike-delivery-health",
    enabled: true,
    severity: "warn",
    config: {
      configVersion: 1,
      delivery: "immediate",
      scope: "all",
      channelIds: ["primary"],
      threshold: 1,
      evaluationIntervalSeconds: 3_600,
      dedupeWindowSeconds: 300,
      baselineWindowDays: 14,
      comparisonWindowDays: 1,
      suppressions: [],
      parameters: {},
      ...config,
    },
  };
  return { tenantId, policyDomain, rule, config: rule.config, now };
}

function sqliteTenantDatabase(sqlite: ReturnType<typeof migratedDatabase>): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: SQLInputValue[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values as SQLInputValue[];
          return statement;
        },
        first: () => Promise.resolve(sqlite.prepare(sql).get(...bindings) ?? null),
        all: () => Promise.resolve({ results: sqlite.prepare(sql).all(...bindings) }),
        run: () => Promise.resolve(sqlite.prepare(sql).run(...bindings)),
      };
      return statement;
    },
  };
}

function seedDmarcFailureSpike(
  sqlite: ReturnType<typeof migratedDatabase>,
  tenantId: string,
  policyDomain: string,
  at: Date,
): void {
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Tenant A", "2026-08-01T00:00:00.000Z");

  const insertReport = sqlite.prepare(
    `INSERT INTO report (
       id, tenant_id, report_type, reporter_org, reporter_email,
       external_report_id, policy_domain, period_start, period_end,
       r2_key, schema_generation, received_at, record_count
     ) VALUES (?, ?, 'dmarc-aggregate', ?, ?, ?, ?, ?, ?, ?, 'rfc9990', ?, 1)`,
  );
  const insertRow = sqlite.prepare(
    `INSERT INTO dmarc_row (
       id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
     ) VALUES (?, ?, ?, ?, ?, 'none', ?, ?, ?)`,
  );

  const comparisonEnd = Math.floor(at.getTime() / 1_000);
  const comparisonStart = comparisonEnd - 86_400;
  for (let day = 0; day < 14; day += 1) {
    const periodEnd = comparisonStart - day * 86_400 - 3_600;
    const reportId = day + 1;
    insertReport.run(
      reportId,
      tenantId,
      "Reporter",
      "reports@reporter.example.invalid",
      `base-${String(day)}`,
      policyDomain,
      periodEnd - 3_600,
      periodEnd,
      `raw/base-${String(day)}.xml`,
      at.toISOString(),
    );
    insertRow.run(reportId * 2, tenantId, reportId, "192.0.2.10", 10, "fail", "fail", policyDomain);
    insertRow.run(
      reportId * 2 + 1,
      tenantId,
      reportId,
      "192.0.2.11",
      990,
      "pass",
      "pass",
      policyDomain,
    );
  }

  const spikeReportId = 50;
  const spikeEnd = comparisonEnd - 3_600;
  insertReport.run(
    spikeReportId,
    tenantId,
    "Reporter",
    "reports@reporter.example.invalid",
    "spike-1",
    policyDomain,
    spikeEnd - 3_600,
    spikeEnd,
    "raw/spike-1.xml",
    at.toISOString(),
  );
  insertRow.run(100, tenantId, spikeReportId, "192.0.2.10", 200, "fail", "fail", policyDomain);
  insertRow.run(101, tenantId, spikeReportId, "192.0.2.11", 800, "pass", "pass", policyDomain);
}
