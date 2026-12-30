import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import {
  periodicSummaryData,
  renderStakeholderSummary,
  renderTechnicalReport,
} from "../../../src/features/exports/formats";
import { createD1ScheduledExportDataSource } from "../../../src/features/exports/source";
import { migratedDatabase } from "../../support/migrated-database";

const period = {
  key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
  start: "2026-08-01T00:00:00.000Z",
  end: "2026-08-02T00:00:00.000Z",
} as const;

describe("scheduled export D1 snapshot source", () => {
  it("keeps concurrent D1 snapshot reads below the connection ceiling", async () => {
    const reads = delayedDatabase(snapshotRows);
    const source = createD1ScheduledExportDataSource(reads.database);

    const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);

    expect(reads.metrics.maxActive).toBe(5);
    expect(reads.metrics.maxActive).toBeLessThan(6);
    expect(reads.metrics.calls).toHaveLength(9);
    expect(new Set(reads.metrics.calls)).toEqual(
      new Set<SnapshotQueryKind>([
        "domains",
        "metrics",
        "assessments",
        "findings",
        "changes",
        "complianceTrend",
        "topSources",
        "reportInclusion",
      ]),
    );
    expect(snapshot.totals.domainsTotal).toBe(1);
  });

  it("keeps each result mapped to its loader when reads complete out of order", async () => {
    const reads = delayedDatabase(snapshotRows, {
      delays: {
        domains: 20,
        metrics: 1,
        assessments: 3,
        findings: 4,
        changes: 5,
        complianceTrend: 0,
        topSources: 0,
      },
    });
    const source = createD1ScheduledExportDataSource(reads.database);

    const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);

    expect(snapshot.complianceTrend).toEqual({
      direction: "improved",
      startScore: 40,
      endScore: 80,
      domainsCompared: 1,
    });
    expect(snapshot.topSources).toEqual([
      {
        name: "mapped-source",
        messageCount: 6,
        alignedMessageCount: 5,
        alignedPassRate: 5 / 6,
      },
    ]);
    expect(snapshot.domains).toMatchObject([
      {
        policyDomain: "mapped.example",
        messageCount: 11,
        alignedPassRate: 8 / 11,
        reportCount: 2,
      },
    ]);
  });

  it("reports operator-included reports separately from default-included reports", async () => {
    const source = createD1ScheduledExportDataSource(
      fixtureDatabase((sql) => {
        if (sql.includes("operator_included_report_count")) {
          return [
            {
              tenant_id: "tenant-a",
              default_included_report_count: 2,
              operator_included_report_count: 1,
            },
          ];
        }
        return snapshotRows(snapshotQueryKind(sql));
      }),
    );

    await expect(
      source.loadSnapshot("tenant-a", { kind: "all-domains" }, period),
    ).resolves.toMatchObject({
      reportInclusion: {
        defaultIncludedReportCount: 2,
        operatorIncludedReportCount: 1,
      },
    });
  });

  it("propagates a loader rejection unchanged without creating a snapshot", async () => {
    const sentinel = new Error("sentinel D1 failure");
    const reads = delayedDatabase(snapshotRows, {
      rejectKind: "findings",
      rejection: sentinel,
    });
    const source = createD1ScheduledExportDataSource(reads.database);

    await expect(source.loadSnapshot("tenant-a", { kind: "all-domains" }, period)).rejects.toBe(
      sentinel,
    );
  });

  it("keeps skipped checks out of the checked-domain total", async () => {
    const source = createD1ScheduledExportDataSource(
      fixtureDatabase((sql) => {
        if (sql.includes("operator_included_report_count")) {
          return [
            {
              tenant_id: "tenant-a",
              default_included_report_count: 2,
              operator_included_report_count: 0,
            },
          ];
        }
        if (sql.includes("FROM monitored_domain")) {
          return [
            { tenant_id: "tenant-a", domain: "example.invalid" },
            { tenant_id: "tenant-a", domain: "unchecked.example.invalid" },
          ];
        }
        if (sql.includes("LEFT JOIN dmarc_row")) {
          return [
            {
              tenant_id: "tenant-a",
              policy_domain: "example.invalid",
              message_count: 10,
              aligned_message_count: 8,
              failed_message_weight: 2,
              report_count: 2,
            },
            {
              tenant_id: "tenant-a",
              policy_domain: "inactive.example.invalid",
              message_count: 100,
              aligned_message_count: 100,
              failed_message_weight: 0,
              report_count: 4,
            },
          ];
        }
        if (sql.includes("source_name")) {
          return [
            {
              tenant_id: "tenant-a",
              source_name: "Example Mail",
              message_count: 7,
              aligned_message_count: 6,
              failed_message_weight: 1,
            },
          ];
        }
        if (sql.includes("domains_compared")) {
          return [
            {
              tenant_id: "tenant-a",
              start_score: 70,
              end_score: 80,
              domains_compared: 1,
            },
          ];
        }
        if (sql.includes("assessment_finding AS finding")) {
          return [
            {
              tenant_id: "tenant-a",
              domain: "example.invalid",
              check_id: "dns-availability",
              status: "skipped",
              severity: "warn",
              detail: "Resolver was unavailable.",
            },
          ];
        }
        if (sql.includes("FROM assessment_run")) {
          return [
            {
              tenant_id: "tenant-a",
              id: 7,
              domain: "example.invalid",
              score: 80,
              grade: "B",
              outcome: "partial",
              finished_at: "2026-08-01T12:00:00.000Z",
            },
          ];
        }
        if (sql.includes("FROM alert_event")) return [];
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );

    await expect(
      source.loadSnapshot("tenant-a", { kind: "all-domains" }, period),
    ).resolves.toMatchObject({
      totals: {
        messageCount: 10,
        alignedMessageCount: 8,
        failedMessageCount: 2,
        reportCount: 2,
        domainsTotal: 2,
        domainsChecked: 0,
      },
      complianceTrend: {
        direction: "improved",
        startScore: 70,
        endScore: 80,
        domainsCompared: 1,
      },
      topSources: [
        {
          name: "Example Mail",
          messageCount: 7,
          alignedMessageCount: 6,
        },
      ],
      domains: [
        {
          policyDomain: "example.invalid",
          posture: "could-not-check",
          alignedPassRate: 0.8,
          criticalFindings: 0,
          warningFindings: 1,
        },
        {
          policyDomain: "unchecked.example.invalid",
          posture: "unchecked",
          messageCount: null,
          alignedPassRate: null,
        },
      ],
      findings: [
        {
          policyDomain: "example.invalid",
          title: "dns-availability",
          status: "skipped",
          severity: "warn",
        },
      ],
    });
  });

  it("represents a period with no report observations as unavailable", async () => {
    const source = createD1ScheduledExportDataSource(
      fixtureDatabase((sql) => {
        if (sql.includes("operator_included_report_count")) {
          return [];
        }
        if (sql.includes("FROM monitored_domain")) {
          return [{ tenant_id: "tenant-a", domain: "example.invalid" }];
        }
        if (sql.includes("domains_compared")) return [];
        if (sql.includes("FROM assessment_run")) return [];
        if (sql.includes("FROM assessment_finding")) return [];
        if (sql.includes("FROM alert_event")) return [];
        if (sql.includes("LEFT JOIN dmarc_row") || sql.includes("source_name")) return [];
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );

    await expect(
      source.loadSnapshot("tenant-a", { kind: "all-domains" }, period),
    ).resolves.toMatchObject({
      totals: {
        messageCount: null,
        alignedMessageCount: null,
        failedMessageCount: null,
        reportCount: null,
      },
      topSources: [],
      complianceTrend: { direction: "unavailable", domainsCompared: 0 },
    });
  });

  it("queries distinct adjacent half-open periods and excludes the current end boundary", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        received_at TEXT NOT NULL,
        authenticity_effective_disposition TEXT
      );
      CREATE TABLE dmarc_row (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        count INTEGER NOT NULL,
        dkim_evaluated TEXT NOT NULL,
        spf_evaluated TEXT NOT NULL
      );
      INSERT INTO report VALUES
        (1, 'tenant-a', 'mapped.example', '2026-07-31T12:00:00.000Z', 'include'),
        (2, 'tenant-a', 'mapped.example', '2026-08-01T12:00:00.000Z', 'include'),
        (3, 'tenant-a', 'mapped.example', '2026-08-02T00:00:00.000Z', 'include');
      INSERT INTO dmarc_row VALUES
        ('tenant-a', 1, 15, 'pass', 'fail'),
        ('tenant-a', 1, 5, 'fail', 'fail'),
        ('tenant-a', 2, 8, 'pass', 'fail'),
        ('tenant-a', 2, 2, 'fail', 'fail'),
        ('tenant-a', 3, 100, 'pass', 'pass');
    `);
    const metricBindings: unknown[][] = [];
    const database: TenantDatabase = {
      prepare(sql) {
        let bindings: unknown[] = [];
        const statement: TenantStatement = {
          bind(...values) {
            bindings = values;
            return this;
          },
          async all() {
            const kind = snapshotQueryKind(sql);
            if (kind === "metrics") {
              metricBindings.push(bindings);
              return {
                results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) as unknown[],
              };
            }
            return { results: snapshotRows(kind) };
          },
          async first() {
            return null;
          },
          async run() {
            return {};
          },
        };
        return statement;
      },
    };
    const source = createD1ScheduledExportDataSource(database);

    const result = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period, {
      key: "2026-07-31T00:00:00.000Z/2026-08-01T00:00:00.000Z",
      start: "2026-07-31T00:00:00.000Z",
      end: "2026-08-01T00:00:00.000Z",
    });

    expect(metricBindings).toEqual([
      ["tenant-a", period.start, period.end, 1001],
      ["tenant-a", "2026-07-31T00:00:00.000Z", period.start, 1001],
    ]);
    expect(result.totals).toMatchObject({
      messageCount: 10,
      alignedMessageCount: 8,
      reportCount: 1,
    });
    expect(result.previousPeriod).toMatchObject({
      messageCount: 20,
      alignedPassRate: 0.75,
      reportCount: 1,
    });
    sqlite.close();
  });

  it("loads only the latest scoped assessment findings in deterministic order", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE assessment_run (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE assessment_finding (
        tenant_id TEXT NOT NULL,
        assessment_run_id INTEGER NOT NULL,
        check_id TEXT NOT NULL,
        status TEXT NOT NULL,
        severity TEXT NOT NULL,
        detail TEXT
      );
    `);
    const addRun = sqlite.prepare(
      "INSERT INTO assessment_run (id, tenant_id, domain, started_at, finished_at) VALUES (?, ?, ?, ?, ?)",
    );
    const addFinding = sqlite.prepare(
      "INSERT INTO assessment_finding (tenant_id, assessment_run_id, check_id, status, severity, detail) VALUES (?, ?, ?, ?, ?, ?)",
    );
    addRun.run(1, "tenant-a", "alpha.example", "2026-08-01T08:00:00.000Z", null);
    addRun.run(2, "tenant-a", "alpha.example", "2026-08-01T12:00:00.000Z", null);
    addRun.run(3, "tenant-a", "alpha.example", "2026-08-01T12:00:00.000Z", null);
    addRun.run(4, "tenant-a", "beta.example", "2026-08-01T14:00:00.000Z", null);
    addRun.run(5, "tenant-a", "alpha.example", period.end, null);
    addRun.run(6, "tenant-b", "alpha.example", "2026-08-01T16:00:00.000Z", null);
    addFinding.run("tenant-a", 1, "old", "fail", "critical", null);
    addFinding.run("tenant-a", 2, "tied-but-older", "fail", "critical", null);
    addFinding.run("tenant-a", 3, "alpha", "pass", "info", null);
    addFinding.run("tenant-a", 3, "zeta", "warn", "warn", "latest alpha finding");
    addFinding.run("tenant-a", 4, "beta", "pass", "info", null);
    addFinding.run("tenant-a", 5, "future", "fail", "critical", null);
    addFinding.run("tenant-b", 6, "other-tenant", "fail", "critical", null);

    const queries: string[] = [];
    const source = createD1ScheduledExportDataSource(
      sqliteFindingsDatabase(sqlite, (sql) => {
        queries.push(sql);
        if (sql.includes("FROM monitored_domain")) {
          return [
            { tenant_id: "tenant-a", domain: "alpha.example" },
            { tenant_id: "tenant-a", domain: "beta.example" },
          ];
        }
        return snapshotRows(snapshotQueryKind(sql));
      }),
    );

    await expect(
      source.loadSnapshot("tenant-a", { kind: "all-domains" }, period),
    ).resolves.toMatchObject({
      findings: [
        { policyDomain: "alpha.example", title: "alpha", status: "pass", severity: "info" },
        {
          policyDomain: "alpha.example",
          title: "zeta",
          status: "warn",
          severity: "warn",
          detail: "latest alpha finding",
        },
        { policyDomain: "beta.example", title: "beta", status: "pass", severity: "info" },
      ],
    });
    await expect(
      source.loadSnapshot(
        "tenant-a",
        { kind: "policy-domain", policyDomain: "alpha.example" },
        period,
      ),
    ).resolves.toMatchObject({
      findings: [
        { policyDomain: "alpha.example", title: "alpha", status: "pass", severity: "info" },
        {
          policyDomain: "alpha.example",
          title: "zeta",
          status: "warn",
          severity: "warn",
          detail: "latest alpha finding",
        },
      ],
    });

    const findingQueries = queries.filter((sql) => sql.includes("assessment_finding AS finding"));
    expect(findingQueries).toHaveLength(2);
    for (const sql of findingQueries) {
      expect(sql).toContain("WITH latest_assessments AS");
      expect(sql).toContain("ROW_NUMBER() OVER");
      expect(sql).toContain("WHERE candidate.tenant_id = ?");
      expect(sql).toContain("AND candidate.started_at < ?");
      expect(sql).toContain("ORDER BY assessment.domain, finding.check_id");
      expect(sql).toContain("LIMIT ?");
      expect(sql).not.toContain("SELECT latest.id");
      expect(sql).not.toContain("assessment.id = (");
    }
    expect(findingQueries[1]).toContain("AND candidate.domain = ?");
    sqlite.close();
  });

  it("bounds oversized stored message counts in export snapshot totals, domains, previous period and top sources", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-07-01T00:00:00.000Z");
      const insertDomain = sqlite.prepare(
        `INSERT INTO monitored_domain (
           tenant_id, domain, added_at, ingest_mode, report_token, is_active
         ) VALUES ('tenant-a', ?, '2026-07-01T00:00:00.000Z', 'shared-token', ?, 1)`,
      );
      insertDomain.run("alpha.example.invalid", "tok-alpha");
      insertDomain.run("beta.example.invalid", "tok-beta");

      sqlite
        .prepare(
          `INSERT INTO source (
             tenant_id, ip, provider_key, as_org, first_seen, last_seen
           ) VALUES ('tenant-a', '192.0.2.70', 'Example Mailer', NULL,
             '2026-07-31T00:00:00.000Z', '2026-08-01T12:00:00.000Z')`,
        )
        .run();

      const insertReport = sqlite.prepare(
        `INSERT INTO report (
           id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end,
           r2_key, schema_generation, received_at, record_count,
           authenticity_confidence_score, authenticity_flagged,
           authenticity_excluded_by_default, authenticity_effective_disposition
         ) VALUES (?, 'tenant-a', 'dmarc-aggregate', 'Example Receiver',
           'reports@receiver.example.invalid', ?, ?, 1785456000, 1785542400,
           ?, 'rfc9990', ?, 2, 100, 0, 0, 'include')`,
      );
      insertReport.run(
        1,
        "curr-alpha",
        "alpha.example.invalid",
        "raw/curr-alpha.xml",
        "2026-08-01T12:00:00.000Z",
      );
      insertReport.run(
        2,
        "curr-beta",
        "beta.example.invalid",
        "raw/curr-beta.xml",
        "2026-08-01T12:00:00.000Z",
      );
      insertReport.run(
        3,
        "prev-alpha",
        "alpha.example.invalid",
        "raw/prev-alpha.xml",
        "2026-07-31T12:00:00.000Z",
      );

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', ?, ?, ?, 'none', ?, ?, ?)`,
      );
      // Current alpha: 50% aligned with both aligned and failed sums exceeding 2^63 - 1.
      insertRow.run(
        1,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "pass",
        "pass",
        "alpha.example.invalid",
      );
      insertRow.run(
        1,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "pass",
        "pass",
        "alpha.example.invalid",
      );
      insertRow.run(
        1,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "fail",
        "fail",
        "alpha.example.invalid",
      );
      insertRow.run(
        1,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "fail",
        "fail",
        "alpha.example.invalid",
      );
      // Current beta: large counts so cross-domain JS addition also saturates safely.
      insertRow.run(
        2,
        "198.51.100.71",
        6_000_000_000_000_000,
        "pass",
        "pass",
        "beta.example.invalid",
      );
      insertRow.run(
        2,
        "198.51.100.71",
        6_000_000_000_000_000,
        "pass",
        "pass",
        "beta.example.invalid",
      );
      // Previous alpha: 50% aligned with sum exceeding 2^63 - 1.
      insertRow.run(
        3,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "pass",
        "pass",
        "alpha.example.invalid",
      );
      insertRow.run(
        3,
        "192.0.2.70",
        9_223_372_036_854_775_807n,
        "fail",
        "fail",
        "alpha.example.invalid",
      );

      const source = createD1ScheduledExportDataSource(fullSqliteTenantDatabase(sqlite));
      const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);

      expect(snapshot.totals).toMatchObject({
        messageCount: Number.MAX_SAFE_INTEGER,
        alignedMessageCount: Number.MAX_SAFE_INTEGER,
        reportCount: 2,
      });
      expect(Number.isSafeInteger(snapshot.totals.failedMessageCount)).toBe(true);
      expect(snapshot.totals.failedMessageCount).toBeGreaterThanOrEqual(0);

      expect(snapshot.previousPeriod).toMatchObject({
        messageCount: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 0.5,
        reportCount: 1,
      });

      expect(snapshot.domains).toEqual([
        expect.objectContaining({
          policyDomain: "alpha.example.invalid",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedPassRate: 0.5,
        }),
        expect.objectContaining({
          policyDomain: "beta.example.invalid",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedPassRate: 1,
        }),
      ]);

      expect(snapshot.topSources).toEqual([
        {
          name: "Example Mailer",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedMessageCount: Number.MAX_SAFE_INTEGER,
          alignedPassRate: 0.5,
        },
        {
          name: "Unidentified source",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedMessageCount: Number.MAX_SAFE_INTEGER,
          alignedPassRate: 1,
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("preserves full-weight current aligned pass rate and failed count when combined domain volume exceeds MAX_SAFE_INTEGER", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-07-01T00:00:00.000Z");
      const insertDomain = sqlite.prepare(
        `INSERT INTO monitored_domain (
           tenant_id, domain, added_at, ingest_mode, report_token, is_active
         ) VALUES ('tenant-a', ?, '2026-07-01T00:00:00.000Z', 'shared-token', ?, 1)`,
      );
      insertDomain.run("aligned.example.invalid", "tok-aligned");
      insertDomain.run("failing.example.invalid", "tok-failing");

      const insertReport = sqlite.prepare(
        `INSERT INTO report (
           id, tenant_id, report_type, reporter_org, reporter_email,
           external_report_id, policy_domain, period_start, period_end,
           r2_key, schema_generation, received_at, record_count,
           authenticity_confidence_score, authenticity_flagged,
           authenticity_excluded_by_default, authenticity_effective_disposition
         ) VALUES (?, 'tenant-a', 'dmarc-aggregate', 'Example Receiver',
           'reports@receiver.example.invalid', ?, ?, 1785456000, 1785542400,
           ?, 'rfc9990', '2026-08-01T12:00:00.000Z', 1, 100, 0, 0, 'include')`,
      );
      insertReport.run(1, "curr-aligned", "aligned.example.invalid", "raw/curr-aligned.xml");
      insertReport.run(2, "curr-failing", "failing.example.invalid", "raw/curr-failing.xml");

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', ?, ?, ?, 'none', ?, ?, ?)`,
      );
      insertRow.run(
        1,
        "192.0.2.80",
        6_000_000_000_000_000,
        "pass",
        "pass",
        "aligned.example.invalid",
      );
      insertRow.run(
        2,
        "198.51.100.81",
        6_000_000_000_000_000,
        "fail",
        "fail",
        "failing.example.invalid",
      );

      const source = createD1ScheduledExportDataSource(fullSqliteTenantDatabase(sqlite));
      const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);

      expect(snapshot.totals).toMatchObject({
        messageCount: Number.MAX_SAFE_INTEGER,
        alignedMessageCount: 6_000_000_000_000_000,
        failedMessageCount: 6_000_000_000_000_000,
        alignedPassRate: 0.5,
        reportCount: 2,
      });
      expect(periodicSummaryData(snapshot)).toMatchObject({
        messageCount: Number.MAX_SAFE_INTEGER,
        alignedPassRate: 50,
      });
      expect(renderStakeholderSummary(snapshot)).toContain(
        "<span>Aligned pass rate</span><strong>50%</strong>",
      );
      expect(renderTechnicalReport(snapshot)).toContain("- Failed messages: 6000000000000000");
    } finally {
      sqlite.close();
    }
  });

  it.each([
    { dkim: "pass", spf: "pass", aligned: 1000, failed: 0, rate: 1 },
    { dkim: "none", spf: "softfail", aligned: 0, failed: 0, rate: null },
    { dkim: "FAIL", spf: "FaIl", aligned: 0, failed: 1000, rate: 0 },
    { dkim: "PaSs", spf: "unknown", aligned: 1000, failed: 0, rate: 1 },
  ])(
    "keeps unknown volume but evaluates only definite outcomes alongside $dkim/$spf",
    async ({ dkim, spf, aligned, failed, rate }) => {
      const sqlite = migratedDatabase();
      try {
        sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'Tenant A', '2026-07-01T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES ('tenant-a', 'example.invalid', '2026-07-01T00:00:00.000Z', 'shared-token', 'tok-example', 1);
        INSERT INTO report (id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count)
          VALUES (1, 'tenant-a', 'dmarc-aggregate', 'Receiver', 'reports@receiver.example.invalid', 'current',
            'example.invalid', 1785456000, 1785542400, 'raw/current.xml', 'rfc9990', '2026-08-01T12:00:00.000Z', 2);
      `);
        const insert =
          sqlite.prepare(`INSERT INTO dmarc_row (tenant_id, report_id, source_ip, count,
        disposition, dkim_evaluated, spf_evaluated, header_from)
        VALUES ('tenant-a', 1, '192.0.2.90', 1000, 'none', ?, ?, 'example.invalid')`);
        insert.run("temperror", "fail");
        insert.run(dkim, spf);
        const source = createD1ScheduledExportDataSource(fullSqliteTenantDatabase(sqlite));
        const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);
        const volume = { messageCount: 2000, alignedPassRate: rate };
        expect(snapshot.totals).toMatchObject({
          ...volume,
          alignedMessageCount: aligned,
          failedMessageCount: failed,
        });
        expect(snapshot.domains).toMatchObject([volume]);
        expect(snapshot.topSources).toMatchObject([{ ...volume, alignedMessageCount: aligned }]);
        sqlite.exec("UPDATE report SET received_at = '2026-07-31T12:00:00.000Z'");
        const next = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);
        expect(next.previousPeriod).toMatchObject(volume);
      } finally {
        sqlite.close();
      }
    },
  );

  it("preserves full-weight alignment rate for top sending sources when combined volume exceeds MAX_SAFE_INTEGER", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-07-01T00:00:00.000Z");
      sqlite
        .prepare(
          `INSERT INTO monitored_domain (
             tenant_id, domain, added_at, ingest_mode, report_token, is_active
           ) VALUES ('tenant-a', 'example.invalid', '2026-07-01T00:00:00.000Z',
             'shared-token', 'tok-example', 1)`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO source (
             tenant_id, ip, provider_key, as_org, first_seen, last_seen
           ) VALUES ('tenant-a', '192.0.2.90', 'Example Mailer', NULL,
             '2026-07-31T00:00:00.000Z', '2026-08-01T12:00:00.000Z')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email,
             external_report_id, policy_domain, period_start, period_end,
             r2_key, schema_generation, received_at, record_count,
             authenticity_confidence_score, authenticity_flagged,
             authenticity_excluded_by_default, authenticity_effective_disposition
           ) VALUES (1, 'tenant-a', 'dmarc-aggregate', 'Example Receiver',
             'reports@receiver.example.invalid', 'curr-top-source', 'example.invalid',
             1785456000, 1785542400, 'raw/curr-top-source.xml', 'rfc9990',
             '2026-08-01T12:00:00.000Z', 2, 100, 0, 0, 'include')`,
        )
        .run();

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', 1, '192.0.2.90', ?, 'none', ?, ?, 'example.invalid')`,
      );
      insertRow.run(6_000_000_000_000_000, "pass", "pass");
      insertRow.run(6_000_000_000_000_000, "fail", "fail");

      const source = createD1ScheduledExportDataSource(fullSqliteTenantDatabase(sqlite));
      const snapshot = await source.loadSnapshot("tenant-a", { kind: "all-domains" }, period);

      expect(snapshot.topSources).toEqual([
        {
          name: "Example Mailer",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedMessageCount: 6_000_000_000_000_000,
          alignedPassRate: 0.5,
        },
      ]);

      const summary = renderStakeholderSummary(snapshot);
      expect(summary).toContain(
        "<li><strong>Example Mailer</strong> — 9,007,199,254,740,991 messages; 50% aligned</li>",
      );
      expect(summary).not.toContain("66.61% aligned");
    } finally {
      sqlite.close();
    }
  });
});

function fullSqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql): TenantStatement {
      let bindings: readonly unknown[] = [];
      const statement: TenantStatement = {
        bind(...values) {
          bindings = values;
          return this;
        },
        async first() {
          return sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null;
        },
        async all() {
          return {
            results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) as unknown[],
          };
        },
        async run() {
          return sqlite.prepare(sql).run(...sqliteBindings(bindings));
        },
      };
      return statement;
    },
  };
}

function fixtureDatabase(rows: (sql: string) => Record<string, unknown>[]): TenantDatabase {
  return {
    prepare(sql) {
      const statement = {
        bind() {
          return statement;
        },
        all() {
          return Promise.resolve({ results: rows(sql) });
        },
        first() {
          return Promise.resolve(rows(sql)[0] ?? null);
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function sqliteFindingsDatabase(
  sqlite: DatabaseSync,
  fixtureRows: (sql: string) => Record<string, unknown>[],
): TenantDatabase {
  return {
    prepare(sql): TenantStatement {
      let bindings: readonly unknown[] = [];
      const statement: TenantStatement = {
        bind(...values) {
          bindings = values;
          return this;
        },
        async first() {
          return fixtureRows(sql)[0] ?? null;
        },
        async all() {
          const rows = fixtureRows(sql);
          if (sql.includes("assessment_finding AS finding")) {
            return {
              results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) as unknown[],
            };
          }
          return { results: rows };
        },
        async run() {
          return {};
        },
      };
      return statement;
    },
  };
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

type SnapshotQueryKind =
  | "domains"
  | "metrics"
  | "assessments"
  | "findings"
  | "changes"
  | "complianceTrend"
  | "topSources"
  | "reportInclusion";

interface DelayedDatabase {
  readonly database: TenantDatabase;
  readonly metrics: {
    readonly calls: SnapshotQueryKind[];
    readonly maxActive: number;
  };
}

function delayedDatabase(
  rows: (kind: SnapshotQueryKind) => Record<string, unknown>[],
  options: {
    readonly delays?: Partial<Record<SnapshotQueryKind, number>>;
    readonly rejectKind?: SnapshotQueryKind;
    readonly rejection?: unknown;
  } = {},
): DelayedDatabase {
  let active = 0;
  const metrics = {
    calls: [] as SnapshotQueryKind[],
    maxActive: 0,
  };
  const database: TenantDatabase = {
    prepare(sql) {
      const kind = snapshotQueryKind(sql);
      const statement = {
        bind() {
          return statement;
        },
        all() {
          metrics.calls.push(kind);
          active += 1;
          metrics.maxActive = Math.max(metrics.maxActive, active);
          return new Promise<{ results: unknown[] }>((resolve, reject) => {
            setTimeout(() => {
              active -= 1;
              if (kind === options.rejectKind) {
                reject(options.rejection ?? new Error(`Unexpected ${kind} rejection`));
              } else {
                resolve({ results: rows(kind) });
              }
            }, options.delays?.[kind] ?? 0);
          });
        },
        first() {
          return Promise.resolve(rows(kind)[0] ?? null);
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
  return { database, metrics };
}

function snapshotQueryKind(sql: string): SnapshotQueryKind {
  if (sql.includes("operator_included_report_count")) return "reportInclusion";
  if (sql.includes("source_name")) return "topSources";
  if (sql.includes("domains_compared")) return "complianceTrend";
  if (sql.includes("assessment_finding AS finding")) return "findings";
  if (sql.includes("FROM alert_event")) return "changes";
  if (sql.includes("LEFT JOIN dmarc_row")) return "metrics";
  if (sql.includes("FROM assessment_run AS candidate")) return "assessments";
  if (sql.includes("FROM monitored_domain")) return "domains";
  throw new Error(`Unexpected query: ${sql}`);
}

function snapshotRows(kind: SnapshotQueryKind): Record<string, unknown>[] {
  switch (kind) {
    case "domains":
      return [{ tenant_id: "tenant-a", domain: "mapped.example" }];
    case "metrics":
      return [
        {
          tenant_id: "tenant-a",
          policy_domain: "mapped.example",
          message_count: 11,
          aligned_message_count: 8,
          failed_message_weight: 3,
          report_count: 2,
        },
      ];
    case "assessments":
      return [
        {
          tenant_id: "tenant-a",
          id: 7,
          domain: "mapped.example",
          score: 80,
          grade: "B",
          outcome: "complete",
          finished_at: "2026-08-01T12:00:00.000Z",
        },
      ];
    case "findings":
    case "changes":
      return [];
    case "complianceTrend":
      return [
        {
          tenant_id: "tenant-a",
          start_score: 40,
          end_score: 80,
          domains_compared: 1,
        },
      ];
    case "topSources":
      return [
        {
          tenant_id: "tenant-a",
          source_name: "mapped-source",
          message_count: 6,
          aligned_message_count: 5,
          failed_message_weight: 1,
        },
      ];
    case "reportInclusion":
      return [
        {
          tenant_id: "tenant-a",
          default_included_report_count: 2,
          operator_included_report_count: 0,
        },
      ];
  }
}
