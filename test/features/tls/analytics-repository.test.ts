import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1TlsRptAnalyticsRepository } from "../../../src/features/tls/analytics-repository";
import { migratedDatabase } from "../../support/migrated-database";

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

describe("TLS-RPT analytics repository", () => {
  it("projects tenant-scoped trends, failure explanations, MX ranking, and reporter coverage", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1TlsRptAnalyticsRepository(
      database(
        [
          [
            trendRow(
              "tenant-a",
              1_787_011_200,
              1_787_097_600,
              "mx-a.invalid, mx-b.invalid",
              90,
              10,
            ),
            trendRow(
              "tenant-a",
              1_787_097_600,
              1_787_184_000,
              "mx-a.invalid, mx-b.invalid",
              40,
              20,
            ),
            trendRow("tenant-a", 1_787_011_200, 1_787_097_600, "mx-b.invalid", 30, 15),
          ],
          [
            failureRow("tenant-a", "certificate-expired", 20),
            failureRow("tenant-a", "starttls-not-supported", 15),
            failureRow("tenant-a", "future-registry-value", 10),
          ],
          [
            failingMxRow("tenant-a", "mx-b.invalid", 32),
            failingMxRow("tenant-a", "mx-a.invalid", 13),
          ],
          [
            reporterRow("tenant-a", "Receiver Alpha", 2, 1_787_011_200, 1_787_184_000, 130, 30),
            reporterRow("tenant-a", "Receiver Beta", 1, 1_787_011_200, 1_787_097_600, 30, 15),
          ],
        ],
        captures,
      ),
    );

    const analytics = await repository.getDomainAnalytics("tenant-a", {
      policyDomain: "Example.Invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(analytics.policyDomain).toBe("example.invalid");
    expect(analytics.totals).toEqual({
      successfulSessions: 160,
      failedSessions: 45,
    });
    expect(analytics.timeSeries).toHaveLength(3);
    expect(analytics.timeSeries[0]).toMatchObject({
      policyMxTargets: ["mx-a.invalid", "mx-b.invalid"],
      successfulSessions: 90,
      failedSessions: 10,
    });
    expect(analytics.failingMxHosts).toEqual([
      {
        rank: 1,
        mxHost: "mx-b.invalid",
        failedSessions: 32,
      },
      {
        rank: 2,
        mxHost: "mx-a.invalid",
        failedSessions: 13,
      },
    ]);
    expect(analytics.failureTypes[0]).toEqual({
      resultType: "certificate-expired",
      failedSessions: 20,
      explanation: "The presented certificate had expired.",
      registered: true,
    });
    expect(analytics.failureTypes[2]).toEqual({
      resultType: "future-registry-value",
      failedSessions: 10,
      explanation:
        "The reporting sender supplied a result type this version does not recognise. Review the stored failure detail.",
      registered: false,
    });
    expect(analytics.reporters).toEqual([
      {
        reporter: "Receiver Alpha",
        reportCount: 2,
        firstPeriodStart: 1_787_011_200,
        lastPeriodEnd: 1_787_184_000,
        successfulSessions: 130,
        failedSessions: 30,
      },
      {
        reporter: "Receiver Beta",
        reportCount: 1,
        firstPeriodStart: 1_787_011_200,
        lastPeriodEnd: 1_787_097_600,
        successfulSessions: 30,
        failedSessions: 15,
      },
    ]);

    expect(captures).toHaveLength(4);
    for (const capture of captures) {
      expect(capture.sql).toMatch(/WHERE\s+r\.tenant_id\s*=\s*\?/iu);
      expect(capture.sql).toMatch(/r\.report_type\s*=\s*'tlsrpt'/iu);
      expect(capture.bindings).toEqual(["tenant-a", "example.invalid", "2026-08-01T00:00:00.000Z"]);
    }
  });

  it("fails closed when any query row crosses the requested tenant", async () => {
    const repository = createD1TlsRptAnalyticsRepository(
      database([[trendRow("tenant-b", 1, 2, "mx.invalid", 1, 0)], [], [], []]),
    );

    await expect(
      repository.getDomainAnalytics("tenant-a", {
        policyDomain: "example.invalid",
        receivedSince: "2026-08-01T00:00:00.000Z",
      }),
    ).rejects.toThrow("tenant boundary");
  });

  it("rejects invalid scope before preparing a query", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1TlsRptAnalyticsRepository(database([[], [], [], []], captures));

    await expect(
      repository.getDomainAnalytics(" ", {
        policyDomain: "example.invalid",
        receivedSince: "2026-08-01T00:00:00.000Z",
      }),
    ).rejects.toThrow("tenantId");
    await expect(
      repository.getDomainAnalytics("tenant-a", {
        policyDomain: " ",
        receivedSince: "2026-08-01T00:00:00.000Z",
      }),
    ).rejects.toThrow("policyDomain");
    await expect(
      repository.getDomainAnalytics("tenant-a", {
        policyDomain: "example.invalid",
        receivedSince: "not-a-date",
      }),
    ).rejects.toThrow("receivedSince");
    expect(captures).toHaveLength(0);
  });

  it("saturates session sums that exceed Number.MAX_SAFE_INTEGER or 64-bit integer limits", async () => {
    const sqlite = migratedDatabase();
    onTestFinished(() => {
      sqlite.close();
    });
    seedTenant(sqlite, "default");

    // Two reports whose failure detail sums exceed Number.MAX_SAFE_INTEGER (2^53 - 1).
    const halfPlus = 5_000_000_000_000_000;
    const policy1 = insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-safe-1",
      policyDomain: "safe-overflow.example.invalid",
      mxHost: "mx-1.example.invalid",
      successCount: halfPlus,
      failureCount: 0,
    });
    const policy2 = insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-safe-2",
      policyDomain: "safe-overflow.example.invalid",
      mxHost: "mx-2.example.invalid",
      successCount: halfPlus,
      failureCount: 0,
    });
    insertTlsFailure(
      sqlite,
      "default",
      policy1,
      "validation-failure",
      "mx-1.example.invalid",
      halfPlus,
    );
    insertTlsFailure(
      sqlite,
      "default",
      policy2,
      "validation-failure",
      "mx-1.example.invalid",
      halfPlus,
    );

    const repository = createD1TlsRptAnalyticsRepository(sqliteTenantDatabase(sqlite));
    const safeOverflow = await repository.getDomainAnalytics("default", {
      policyDomain: "safe-overflow.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(safeOverflow.totals).toEqual({
      successfulSessions: Number.MAX_SAFE_INTEGER,
      failedSessions: 0,
    });
    expect(safeOverflow.timeSeries[0]?.successfulSessions).toBe(halfPlus);
    expect(safeOverflow.failureTypes[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(safeOverflow.failingMxHosts[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(safeOverflow.saturated).toBe(true);

    // Two reports whose sums also exceed signed 64-bit integer max (2^63 - 1).
    const nearInt64Half = 9_000_000_000_000_000_000n;
    const int64Policy1 = insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-int64-1",
      policyDomain: "int64-overflow.example.invalid",
      mxHost: "mx-a.example.invalid",
      successCount: nearInt64Half,
      failureCount: nearInt64Half,
    });
    const int64Policy2 = insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-int64-2",
      policyDomain: "int64-overflow.example.invalid",
      mxHost: "mx-a.example.invalid",
      successCount: nearInt64Half,
      failureCount: nearInt64Half,
    });
    insertTlsFailure(
      sqlite,
      "default",
      int64Policy1,
      "certificate-expired",
      "mx-a.example.invalid",
      nearInt64Half,
    );
    insertTlsFailure(
      sqlite,
      "default",
      int64Policy2,
      "certificate-expired",
      "mx-a.example.invalid",
      nearInt64Half,
    );

    const int64Overflow = await repository.getDomainAnalytics("default", {
      policyDomain: "int64-overflow.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(int64Overflow.totals).toEqual({
      successfulSessions: Number.MAX_SAFE_INTEGER,
      failedSessions: Number.MAX_SAFE_INTEGER,
    });
    expect(int64Overflow.failureTypes[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(int64Overflow.failingMxHosts[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(int64Overflow.saturated).toBe(true);

    // Exact MAX_SAFE_INTEGER without exceeding it stays unsaturated.
    insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-exact-max",
      policyDomain: "exact-max.example.invalid",
      mxHost: "mx-exact.example.invalid",
      successCount: Number.MAX_SAFE_INTEGER,
      failureCount: 0,
    });
    const exactMax = await repository.getDomainAnalytics("default", {
      policyDomain: "exact-max.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });
    expect(exactMax.totals.successfulSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(exactMax.saturated).toBe(false);

    // Asymmetric saturated sums preserve the pre-clamping success rate instead of skewing to 50%.
    sqlite.exec("BEGIN");
    for (let index = 1; index <= 100; index += 1) {
      insertTlsPolicy(sqlite, {
        tenantId: "default",
        externalReportId: `rep-ratio-${index}`,
        policyDomain: "ratio-preserve.example.invalid",
        mxHost: "mx-ratio.example.invalid",
        successCount: 1_000_000_000_000_000,
        failureCount: 100_000_000_000_000,
      });
    }
    sqlite.exec("COMMIT");
    const ratioPreserved = await repository.getDomainAnalytics("default", {
      policyDomain: "ratio-preserve.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });
    expect(ratioPreserved.timeSeries[0]?.successfulSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(ratioPreserved.timeSeries[0]?.failedSessions).toBe(Number.MAX_SAFE_INTEGER);
    expect(ratioPreserved.timeSeries[0]?.saturated).toBe(true);
    expect(ratioPreserved.timeSeries[0]?.successRate).toBeCloseTo(90.909, 2);
  });

  it("caps grouped failing MX hosts at top 5,000 and sets truncated flag", async () => {
    const sqlite = migratedDatabase();
    onTestFinished(() => {
      sqlite.close();
    });
    seedTenant(sqlite, "default");

    const policyId = insertTlsPolicy(sqlite, {
      tenantId: "default",
      externalReportId: "rep-mx-cap",
      policyDomain: "mx-cap.example.invalid",
      mxHost: "mx-policy.example.invalid",
      successCount: 50,
      failureCount: 10_001,
    });

    sqlite.exec("BEGIN");
    const insertFailure = sqlite.prepare(`
      INSERT INTO tlsrpt_failure (
        tenant_id, tlsrpt_policy_id, result_type, receiving_mx_hostname, failed_session_count
      ) VALUES ('default', ?, 'validation-failure', ?, ?)
    `);
    for (let index = 1; index <= 5_000; index += 1) {
      insertFailure.run(policyId, `mx-${String(index).padStart(4, "0")}.example.invalid`, 2);
    }
    sqlite.exec("COMMIT");

    const repository = createD1TlsRptAnalyticsRepository(sqliteTenantDatabase(sqlite));
    const atLimit = await repository.getDomainAnalytics("default", {
      policyDomain: "mx-cap.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(atLimit.failingMxHosts).toHaveLength(5_000);
    expect(atLimit.truncated).toBe(false);
    expect(atLimit.saturated).toBe(false);

    insertFailure.run(policyId, "mx-5001.example.invalid", 1);

    const overLimit = await repository.getDomainAnalytics("default", {
      policyDomain: "mx-cap.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(overLimit.failingMxHosts).toHaveLength(5_000);
    expect(overLimit.failingMxHosts[0]?.rank).toBe(1);
    expect(overLimit.failingMxHosts.at(-1)?.rank).toBe(5_000);
    expect(overLimit.failingMxHosts.some((host) => host.mxHost === "mx-5001.example.invalid")).toBe(
      false,
    );
    expect(overLimit.truncated).toBe(true);
    expect(overLimit.totals).toEqual({
      successfulSessions: 50,
      failedSessions: 10_001,
    });
  });

  it("preserves exact overall totals when time-series groups exceed 5,000 rows", async () => {
    const sqlite = migratedDatabase();
    onTestFinished(() => {
      sqlite.close();
    });
    seedTenant(sqlite, "default");

    sqlite.exec("BEGIN");
    const insertReport = sqlite.prepare(`
      INSERT INTO report (
        tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        'default', 'tlsrpt', 'Receiver Alpha', 'reports@reporter.example.invalid', ?,
        'timeseries-cap.example.invalid', 1787011200, 1787097600, ?, 'tlsrpt-v1', '2026-08-18T01:00:00.000Z', 1
      )
    `);
    const insertPolicy = sqlite.prepare(`
      INSERT INTO tlsrpt_policy (
        tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
      ) VALUES ('default', ?, 'sts', 'timeseries-cap.example.invalid', ?, 3, 1)
    `);
    for (let index = 1; index <= 5_001; index += 1) {
      const reportResult = insertReport.run(`rep-ts-${index}`, `raw/tlsrpt/ts-${index}.json`);
      insertPolicy.run(
        reportResult.lastInsertRowid,
        `mx-${String(index).padStart(4, "0")}.example.invalid`,
      );
    }
    sqlite.exec("COMMIT");

    const repository = createD1TlsRptAnalyticsRepository(sqliteTenantDatabase(sqlite));
    const result = await repository.getDomainAnalytics("default", {
      policyDomain: "timeseries-cap.example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
    });

    expect(result.timeSeries).toHaveLength(5_000);
    expect(result.truncated).toBe(true);
    expect(result.totals).toEqual({
      successfulSessions: 15_003,
      failedSessions: 5_001,
    });
  });
});

function seedTenant(sqlite: DatabaseSync, tenantId: string): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, 'Test Tenant', '2026-08-01T00:00:00.000Z')`,
    )
    .run(tenantId);
}

function insertTlsPolicy(
  sqlite: DatabaseSync,
  options: {
    readonly tenantId: string;
    readonly externalReportId: string;
    readonly policyDomain: string;
    readonly mxHost: string;
    readonly successCount: number | bigint;
    readonly failureCount: number | bigint;
  },
): number | bigint {
  const report = sqlite
    .prepare(
      `
      INSERT INTO report (
        tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        ?, 'tlsrpt', 'Receiver Alpha', 'reports@reporter.example.invalid', ?,
        ?, 1787011200, 1787097600, ?, 'tlsrpt-v1', '2026-08-18T01:00:00.000Z', 1
      )
    `,
    )
    .run(
      options.tenantId,
      options.externalReportId,
      options.policyDomain,
      `raw/tlsrpt/${options.externalReportId}.json`,
    );
  const policy = sqlite
    .prepare(
      `
      INSERT INTO tlsrpt_policy (
        tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
      ) VALUES (?, ?, 'sts', ?, ?, ?, ?)
    `,
    )
    .run(
      options.tenantId,
      report.lastInsertRowid,
      options.policyDomain,
      options.mxHost,
      options.successCount,
      options.failureCount,
    );
  return policy.lastInsertRowid;
}

function insertTlsFailure(
  sqlite: DatabaseSync,
  tenantId: string,
  policyId: number | bigint,
  resultType: string,
  mxHost: string,
  failedSessionCount: number | bigint,
): void {
  sqlite
    .prepare(
      `
      INSERT INTO tlsrpt_failure (
        tenant_id, tlsrpt_policy_id, result_type, receiving_mx_hostname, failed_session_count
      ) VALUES (?, ?, ?, ?, ?)
    `,
    )
    .run(tenantId, policyId, resultType, mxHost, failedSessionCount);
}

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
  captures: CapturedQuery[] = [],
): TenantDatabase {
  let queryIndex = 0;
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          queryIndex += 1;
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function trendRow(
  tenantId: string,
  periodStart: number,
  periodEnd: number,
  mxHost: string | null,
  successfulSessions: number,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    period_start: periodStart,
    period_end: periodEnd,
    policy_mx_targets: mxHost,
    successful_sessions: successfulSessions,
    failed_sessions: failedSessions,
  };
}

function failureRow(
  tenantId: string,
  resultType: string,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    result_type: resultType,
    failed_sessions: failedSessions,
  };
}

function failingMxRow(
  tenantId: string,
  mxHost: string,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    receiving_mx_hostname: mxHost,
    failed_sessions: failedSessions,
  };
}

function reporterRow(
  tenantId: string,
  reporter: string,
  reportCount: number,
  firstPeriodStart: number,
  lastPeriodEnd: number,
  successfulSessions: number,
  failedSessions: number,
): Record<string, unknown> {
  return {
    tenant_id: tenantId,
    reporter,
    report_count: reportCount,
    first_period_start: firstPeriodStart,
    last_period_end: lastPeriodEnd,
    successful_sessions: successfulSessions,
    failed_sessions: failedSessions,
  };
}
