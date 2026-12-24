import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import {
  correlateTlsPolicyEffectiveness,
  type ServedMtaStsPolicyVersion,
  type TlsPolicyReportObservation,
} from "../../../src/features/tls/policy-effectiveness";
import { createD1TlsPolicyEffectivenessRepository } from "../../../src/features/tls/policy-effectiveness-repository";
import { migratedDatabase } from "../../support/migrated-database";

const testingPolicy: ServedMtaStsPolicyVersion = {
  policyId: "testing-1",
  mode: "testing",
  mxPatterns: ["mx.example.invalid"],
  maxAge: 86_400,
  publishedAt: "2026-08-01T00:00:00.000Z",
};

function observation(
  overrides: Partial<TlsPolicyReportObservation> = {},
): TlsPolicyReportObservation {
  return {
    reportId: 11,
    policyRowId: 21,
    reporter: "Example receiver",
    periodStart: Date.parse("2026-08-03T00:00:00.000Z") / 1_000,
    periodEnd: Date.parse("2026-08-04T00:00:00.000Z") / 1_000,
    policyType: "sts",
    successfulSessions: 120,
    failedSessions: 0,
    failureDetails: [],
    ...overrides,
  };
}

describe("TLS policy effectiveness correlation", () => {
  it("makes successful, unambiguous testing evidence explicit before recommending enforce", () => {
    const result = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [testingPolicy],
      [observation()],
    );

    expect(result.evidenceAvailability).toBe("available");
    expect(result.periods[0]).toMatchObject({
      attribution: "available",
      candidatePolicies: [{ policyId: "testing-1", mode: "testing" }],
    });
    expect(result.failureSummary).toEqual({
      policyAttributable: 0,
      deliveryPath: 0,
      unrelatedPolicy: 0,
      unknown: 0,
    });
    expect(result.testingToEnforce).toMatchObject({
      state: "ready-to-enforce",
      policyId: "testing-1",
    });
  });

  it("separates MTA-STS policy, delivery-path (including validation-failure and certificate-not-yet-valid), unrelated DANE, and unknown failures", () => {
    const result = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [testingPolicy],
      [
        observation({
          failedSessions: 12,
          failureDetails: [
            { resultType: "sts-policy-fetch-error", failedSessions: 2 },
            { resultType: "certificate-expired", failedSessions: 3 },
            { resultType: "validation-failure", failedSessions: 1 },
            { resultType: "certificate-not-yet-valid", failedSessions: 1 },
            { resultType: "tlsa-invalid", failedSessions: 4 },
            { resultType: "unrecognized-custom-error", failedSessions: 1 },
          ],
        }),
      ],
    );

    expect(result.failureSummary).toEqual({
      policyAttributable: 2,
      deliveryPath: 5,
      unrelatedPolicy: 4,
      unknown: 1,
    });
    expect(result.testingToEnforce.state).toBe("cannot-evaluate");
    expect(result.failures.map(({ category }) => category)).toEqual([
      "mta-sts-policy",
      "delivery-path",
      "delivery-path",
      "delivery-path",
      "unrelated-policy",
      "unknown",
    ]);
  });

  it("does not guess an exact version while an older policy may still be cached", () => {
    const result = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [
        { ...testingPolicy, maxAge: 604_800 },
        {
          ...testingPolicy,
          policyId: "testing-2",
          publishedAt: "2026-08-03T12:00:00.000Z",
        },
      ],
      [observation()],
    );

    expect(result.evidenceAvailability).toBe("ambiguous");
    expect(result.periods[0]).toMatchObject({
      attribution: "ambiguous",
      candidatePolicies: [{ policyId: "testing-1" }, { policyId: "testing-2" }],
    });
    expect(result.testingToEnforce.state).toBe("cannot-evaluate");
  });

  it("evaluates the latest testing version without carrying an older version's failures forward", () => {
    const result = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [
        { ...testingPolicy, policyId: "testing-old", maxAge: 0 },
        { ...testingPolicy, policyId: "testing-current", publishedAt: "2026-08-03T00:00:00.000Z" },
      ],
      [
        observation({
          reportId: 10,
          policyRowId: 20,
          periodStart: Date.parse("2026-08-01T06:00:00.000Z") / 1_000,
          periodEnd: Date.parse("2026-08-01T18:00:00.000Z") / 1_000,
          successfulSessions: 10,
          failedSessions: 1,
          failureDetails: [{ resultType: "sts-policy-invalid", failedSessions: 1 }],
        }),
        observation({
          periodStart: Date.parse("2026-08-04T00:00:00.000Z") / 1_000,
          periodEnd: Date.parse("2026-08-05T00:00:00.000Z") / 1_000,
        }),
      ],
    );

    expect(result.failureSummary.policyAttributable).toBe(1);
    expect(result.testingToEnforce).toMatchObject({
      state: "ready-to-enforce",
      policyId: "testing-current",
    });
  });

  it("reports no-report and not-served boundaries as unknown rather than safe", () => {
    const withoutReports = correlateTlsPolicyEffectiveness("example.invalid", [testingPolicy], []);
    const beforeServing = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [testingPolicy],
      [
        observation({
          periodStart: Date.parse("2026-07-01T00:00:00.000Z") / 1_000,
          periodEnd: Date.parse("2026-07-02T00:00:00.000Z") / 1_000,
        }),
      ],
    );

    expect(withoutReports.evidenceAvailability).toBe("no-reports");
    expect(withoutReports.testingToEnforce.state).toBe("cannot-evaluate");
    expect(beforeServing.evidenceAvailability).toBe("not-served");
    expect(beforeServing.testingToEnforce.state).toBe("cannot-evaluate");
  });
});

describe("TLS policy effectiveness repository", () => {
  it("keeps both policy history and TLS-RPT evidence tenant and domain scoped", async () => {
    const captures: { sql: string; bindings: readonly unknown[] }[] = [];
    const resultSets = [
      [
        {
          tenant_id: "tenant-a",
          policy_id: "testing-1",
          mode: "testing",
          mx_patterns: '["mx.example.invalid"]',
          max_age: 86400,
          published_at: "2026-08-01T00:00:00.000Z",
        },
      ],
      [
        {
          tenant_id: "tenant-a",
          report_id: 11,
          policy_row_id: 21,
          reporter: "Example receiver",
          period_start: Date.parse("2026-08-03T00:00:00.000Z") / 1_000,
          period_end: Date.parse("2026-08-04T00:00:00.000Z") / 1_000,
          policy_type: "sts",
          successful_sessions: 120,
          failed_sessions: 0,
          result_type: null,
          detail_failed_sessions: null,
        },
      ],
    ];
    const repository = createD1TlsPolicyEffectivenessRepository(database(resultSets, captures));

    await expect(repository.get("tenant-a", "Example.Invalid")).resolves.toMatchObject({
      policyDomain: "example.invalid",
      evidenceAvailability: "available",
    });
    expect(captures).toHaveLength(2);
    for (const capture of captures) {
      expect(capture.sql).toMatch(/WHERE[\s\S]*tenant_id\s*=\s*\?/iu);
      expect(capture.bindings).toEqual(["tenant-a", "example.invalid"]);
    }
  });

  it("fails closed if either query returns another tenant", async () => {
    const repository = createD1TlsPolicyEffectivenessRepository(
      database([
        [
          {
            tenant_id: "tenant-b",
            policy_id: "testing-1",
            mode: "testing",
            mx_patterns: '["mx.example.invalid"]',
            max_age: 86400,
            published_at: "2026-08-01T00:00:00.000Z",
          },
        ],
        [],
      ]),
    );

    await expect(repository.get("tenant-a", "example.invalid")).rejects.toThrow("tenant boundary");
  });

  it("caps evidence rows at 5,000 and marks readiness unknown when truncated", async () => {
    const evidenceRows = Array.from({ length: 5_001 }, (_, index) => ({
      tenant_id: "tenant-a",
      report_id: index + 1,
      policy_row_id: index + 1,
      reporter: "Example receiver",
      period_start: Date.parse("2026-08-03T00:00:00.000Z") / 1_000,
      period_end: Date.parse("2026-08-04T00:00:00.000Z") / 1_000,
      policy_type: "sts",
      successful_sessions: 10,
      failed_sessions: 0,
      result_type: null,
      detail_failed_sessions: null,
    }));
    const repository = createD1TlsPolicyEffectivenessRepository(
      database([
        [
          {
            tenant_id: "tenant-a",
            policy_id: "testing-1",
            mode: "testing",
            mx_patterns: '["mx.example.invalid"]',
            max_age: 86400,
            published_at: "2026-08-01T00:00:00.000Z",
          },
        ],
        evidenceRows,
      ]),
    );

    const result = await repository.get("tenant-a", "example.invalid");
    expect(result.periods).toHaveLength(5_000);
    expect(result.truncated).toBe(true);
    expect(result.testingToEnforce.state).toBe("cannot-evaluate");
  });

  it("saturates oversized failure sums across observations at Number.MAX_SAFE_INTEGER", async () => {
    const halfPlus = Math.floor(Number.MAX_SAFE_INTEGER / 2) + 100;
    const result = correlateTlsPolicyEffectiveness(
      "example.invalid",
      [testingPolicy],
      [
        observation({
          reportId: 1,
          policyRowId: 1,
          failedSessions: halfPlus,
          failureDetails: [{ resultType: "certificate-expired", failedSessions: halfPlus }],
        }),
        observation({
          reportId: 2,
          policyRowId: 2,
          failedSessions: halfPlus,
          failureDetails: [{ resultType: "certificate-expired", failedSessions: halfPlus }],
        }),
      ],
    );

    expect(result.failures[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(result.failureSummary.deliveryPath).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("retains recent policy transitions and marks potentially overlapping truncated history ambiguous", async () => {
    const sqlite = migratedDatabase();
    onTestFinished(() => {
      sqlite.close();
    });
    sqlite.exec(`
      INSERT OR IGNORE INTO tenant (tenant_id, name, created_at)
      VALUES ('default', 'Default', '2025-01-01T00:00:00.000Z');
      INSERT INTO monitored_domain (
        tenant_id, domain, added_at, ingest_mode, report_token, is_active
      ) VALUES (
        'default', 'history-cap.example.invalid', '2025-01-01T00:00:00.000Z',
        'central', 'synthetic-token', 1
      );
    `);

    const baseMs = Date.parse("2026-07-01T00:00:00.000Z");
    sqlite.exec("BEGIN");
    const insertPolicy = sqlite.prepare(`
      INSERT INTO mta_sts_policy_version (
        tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at
      ) VALUES ('default', 'history-cap.example.invalid', ?, ?, '["mx.example.invalid"]', 86400, 'version: STSv1', ?, ?)
    `);
    for (let index = 1; index <= 5_000; index += 1) {
      const publishedAt = new Date(baseMs + index * 1_000).toISOString();
      insertPolicy.run(`policy${index}`, "testing", publishedAt, publishedAt);
    }
    const latestPublishedAt = "2026-08-01T00:00:00.000Z";
    insertPolicy.run("policy5001", "enforce", latestPublishedAt, latestPublishedAt);

    const reportStart = Math.floor(Date.parse("2026-08-03T00:00:00.000Z") / 1_000);
    const reportEnd = Math.floor(Date.parse("2026-08-04T00:00:00.000Z") / 1_000);
    const reportResult = sqlite
      .prepare(
        `
        INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) VALUES (
          'default', 'tlsrpt', 'Receiver Alpha', 'reports@reporter.example.invalid', 'rep-history-1',
          'history-cap.example.invalid', ?, ?, 'raw/tlsrpt/history-1.json', 'tlsrpt-v1', '2026-08-04T01:00:00.000Z', 1
        )
      `,
      )
      .run(reportStart, reportEnd);
    sqlite
      .prepare(
        `
        INSERT INTO tlsrpt_policy (
          tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
        ) VALUES ('default', ?, 'sts', 'history-cap.example.invalid', 'mx.example.invalid', 100, 0)
      `,
      )
      .run(reportResult.lastInsertRowid);
    sqlite.exec("COMMIT");

    const repository = createD1TlsPolicyEffectivenessRepository(sqliteTenantDatabase(sqlite));
    const result = await repository.get("default", "history-cap.example.invalid");

    expect(result.truncated).toBe(true);
    expect(result.servedPolicies).toHaveLength(5_000);
    expect(result.servedPolicies.at(-1)).toMatchObject({ policyId: "policy5001", mode: "enforce" });
    expect(result.periods[0]).toMatchObject({
      attribution: "ambiguous",
      candidatePolicies: [{ policyId: "policy5001", mode: "enforce" }],
    });
    expect(result.evidenceAvailability).toBe("ambiguous");
    expect(result.testingToEnforce.state).toBe("cannot-evaluate");

    // A period more than max_age (1 year) after the earliest retained revision is unaffected by truncated history.
    const farReportStart = Math.floor(Date.parse("2027-08-10T00:00:00.000Z") / 1_000);
    const farReportEnd = Math.floor(Date.parse("2027-08-11T00:00:00.000Z") / 1_000);
    const farReportResult = sqlite
      .prepare(
        `
        INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) VALUES (
          'default', 'tlsrpt', 'Receiver Alpha', 'reports@reporter.example.invalid', 'rep-history-2',
          'history-cap.example.invalid', ?, ?, 'raw/tlsrpt/history-2.json', 'tlsrpt-v1', '2027-08-11T01:00:00.000Z', 1
        )
      `,
      )
      .run(farReportStart, farReportEnd);
    sqlite
      .prepare(
        `
        INSERT INTO tlsrpt_policy (
          tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
        ) VALUES ('default', ?, 'sts', 'history-cap.example.invalid', 'mx.example.invalid', 100, 0)
      `,
      )
      .run(farReportResult.lastInsertRowid);

    const withFarPeriod = await repository.get("default", "history-cap.example.invalid");
    expect(withFarPeriod.periods[1]).toMatchObject({
      attribution: "available",
      candidatePolicies: [{ policyId: "policy5001", mode: "enforce" }],
    });
  });
});

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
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
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...sqliteBindings(bindings)));
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): (string | number | bigint | null)[] {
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

function database(
  resultSets: readonly (readonly Record<string, unknown>[])[],
  captures: { sql: string; bindings: readonly unknown[] }[] = [],
): TenantDatabase {
  let index = 0;
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(null);
        },
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [...(resultSets[index++] ?? [])] });
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}
