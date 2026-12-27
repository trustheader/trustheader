import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createD1ReportsFeatureRepository } from "../../../src/features/reports/repository.ts";
import { migratedDatabase } from "../../support/migrated-database";

let sqlite;

afterEach(() => sqlite?.close());

describe("report browser D1 filtering", () => {
  it("finds an older matching report and bounds interleaved imports by period", async () => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_type TEXT NOT NULL,
        reporter_org TEXT,
        policy_domain TEXT NOT NULL,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        r2_key TEXT NOT NULL,
        schema_generation TEXT NOT NULL,
        raw_size INTEGER,
        sha256 TEXT,
        authenticity_envelope_from TEXT,
        authenticity_spf_aligned INTEGER,
        authenticity_dkim_aligned INTEGER,
        authenticity_assessed_at TEXT,
        authenticity_detail TEXT,
        authenticity_provenance_source TEXT,
        authenticity_provenance_observed_at TEXT,
        authenticity_source_event_id TEXT,
        authenticity_confidence_score INTEGER,
        authenticity_flagged INTEGER,
        authenticity_excluded_by_default INTEGER,
        authenticity_effective_disposition TEXT,
        raw_deleted_at TEXT
      );
      CREATE TABLE report_warning (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        warning_index INTEGER NOT NULL,
        code TEXT NOT NULL,
        path TEXT,
        message TEXT NOT NULL
      );
      CREATE TABLE report_authenticity_reason (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        reason_index INTEGER NOT NULL,
        code TEXT NOT NULL,
        signal TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE TABLE report_authenticity_override (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        override_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        commit_order INTEGER NOT NULL
      );
      CREATE TABLE report_authenticity_replay (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, policy_domain,
        period_start, period_end, received_at, record_count, r2_key,
        schema_generation
      ) VALUES
        (1, 'tenant-a', 'dmarc-aggregate', 'Target receiver',
          'example.invalid', 100, 200, '2026-08-17T00:00:00.000Z', 1,
          'raw/dmarc-aggregate/2026-08-17/older.xml', 'rfc9990'),
        (2, 'tenant-a', 'tlsrpt', 'Unrelated receiver',
          'example.invalid', 300, 400, '2026-08-18T00:00:00.000Z', 1,
          'raw/tlsrpt/2026-08-18/newer.json', 'rfc8460'),
        (3, 'tenant-a', 'dmarc-aggregate', 'Backfilled receiver',
          'example.invalid', 210, 280, '2026-08-19T00:00:00.000Z', 7,
          'raw/dmarc-aggregate/2026-08-19/backfill.xml', 'rfc9990'),
        (4, 'tenant-a', 'dmarc-aggregate', 'Current receiver',
          'example.invalid', 350, 400, '2026-08-20T00:00:00.000Z', 4312,
          'raw/dmarc-aggregate/2026-08-20/current.xml', 'rfc9990'),
        (5, 'tenant-a', 'dmarc-aggregate', 'Late archive import',
          'example.invalid', 50, 90, '2026-08-21T00:00:00.000Z', 2,
          'raw/dmarc-aggregate/2026-08-21/late-import.xml', 'rfc7489');
    `);
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const reports = await repository.listReportBrowserItems("tenant-a", {
      policyDomain: "example.invalid",
      reporter: "target",
      reportType: "dmarc-aggregate",
      periodStart: 150,
      periodEnd: 250,
      limit: 1,
    });

    expect(reports.map(({ id }) => id)).toEqual([1]);

    const newestPeriods = await repository.listReportBrowserItems("tenant-a", {
      policyDomain: "example.invalid",
      limit: 4,
    });
    expect(newestPeriods.map(({ id, recordCount }) => [id, recordCount])).toEqual([
      [4, 4312],
      [2, 1],
      [3, 7],
      [1, 1],
    ]);
  });
});

describe("source volume D1 classification", () => {
  it("keeps unknown evaluated values out of the pass and fail denominator", async () => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        period_end INTEGER NOT NULL,
        authenticity_effective_disposition TEXT,
        raw_deleted_at TEXT
      );
      CREATE TABLE dmarc_row (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        source_ip TEXT NOT NULL,
        count INTEGER NOT NULL,
        dkim_evaluated TEXT NOT NULL,
        spf_evaluated TEXT NOT NULL
      );
      CREATE TABLE source (
        tenant_id TEXT NOT NULL,
        ip TEXT NOT NULL,
        as_org TEXT,
        provider_key TEXT
      );
      CREATE TABLE report_authenticity_override (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        override_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        commit_order INTEGER NOT NULL
      );
      INSERT INTO report VALUES
        (1, 'tenant-a', 'example.invalid', 200, NULL, NULL),
        (2, 'tenant-a', 'example.invalid', 300, 'exclude', NULL);
      INSERT INTO dmarc_row VALUES
        (1, 'tenant-a', 1, '192.0.2.30', 6, 'temperror', 'fail'),
        (2, 'tenant-a', 1, '192.0.2.30', 4, 'pass', 'unknown'),
        (3, 'tenant-a', 2, '192.0.2.30', 90, 'fail', 'fail');
    `);
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const projection = await repository.getSourceVolume("tenant-a", "example.invalid", 1);

    expect(projection.rows[0]).toMatchObject({
      totalMessages: 10,
      passMessages: 4,
      failMessages: 0,
      unknownMessages: 6,
      alignedPassRate: 100,
    });
  });

  it("separates authentic, operator-included, and unassessed rows using the latest override", async () => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        period_end INTEGER NOT NULL,
        authenticity_effective_disposition TEXT,
        raw_deleted_at TEXT
      );
      CREATE TABLE dmarc_row (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        source_ip TEXT NOT NULL,
        count INTEGER NOT NULL,
        dkim_evaluated TEXT NOT NULL,
        spf_evaluated TEXT NOT NULL
      );
      CREATE TABLE source (
        tenant_id TEXT NOT NULL,
        ip TEXT NOT NULL,
        as_org TEXT,
        provider_key TEXT
      );
      CREATE TABLE report_authenticity_override (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        override_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        commit_order INTEGER NOT NULL
      );
      INSERT INTO report VALUES
        (1, 'tenant-a', 'example.invalid', 200, 'include', NULL),
        (2, 'tenant-a', 'example.invalid', 300, 'include', NULL),
        (3, 'tenant-a', 'example.invalid', 400, NULL, NULL);
      INSERT INTO dmarc_row VALUES
        (1, 'tenant-a', 1, '192.0.2.31', 4, 'pass', 'pass'),
        (2, 'tenant-a', 2, '192.0.2.31', 5, 'fail', 'fail'),
        (3, 'tenant-a', 3, '192.0.2.31', 6, 'temperror', 'fail');
      INSERT INTO report_authenticity_override (
        tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
      ) VALUES
        ('tenant-a', 1, 'override-1', 'include', 'reviewed', 'operator', '2026-08-18T00:00:00Z', 1),
        ('tenant-a', 1, 'override-2', 'clear', 'restored', 'operator', '2026-08-18T00:01:00Z', 2),
        ('tenant-a', 2, 'override-3', 'exclude', 'initial', 'operator', '2026-08-18T00:02:00Z', 3),
        ('tenant-a', 2, 'override-4', 'include', 'reviewed', 'operator', '2026-08-18T00:03:00Z', 4);
    `);
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const projection = await repository.getSourceVolume("tenant-a", "example.invalid", 1);

    expect(projection.rows[0]).toMatchObject({
      totalMessages: 15,
      authenticityOrigins: {
        authenticallyIncluded: 4,
        operatorIncluded: 5,
        unassessed: 6,
      },
    });
  });
});

describe("report evidence migration compatibility", () => {
  it("keeps legacy reports readable and rejects cross-tenant warning rows", async () => {
    sqlite = migratedDatabase("0010_alerting_state.sql");
    sqlite.exec(`
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, discovery_method, period_start,
        period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        1, 'default', 'dmarc-aggregate', 'Example receiver',
        'reports@example.invalid', 'report-1', 'example.invalid', 'treewalk',
        100, 200, 'raw/dmarc-aggregate/2026-08-19/synthetic.xml',
        'rfc9990', '2026-08-19T00:00:00.000Z', 1
      );
    `);
    sqlite.exec(migration("0011_report_evidence.sql"));
    for (const name of [
      "0012_wave9.sql",
      "0013_failure_reports.sql",
      "0014_mta_sts_versions.sql",
      "0015_mta_sts_legacy_none.sql",
      "0016_report_identity.sql",
      "0018_report_authenticity_shape.sql",
      "0034_raw_archive_retention.sql",
    ]) {
      sqlite.exec(migration(name));
    }
    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const [legacy] = await repository.listReportBrowserItems("default", {
      policyDomain: "example.invalid",
      limit: 10,
    });

    expect(legacy.warnings.state).toBe("unavailable");
    expect(legacy.authenticity.label).toBe("Not recorded");
    expect(legacy.archive.downloadHref).toBe("/api/v1/reports/1/raw");

    sqlite.exec("INSERT INTO tenant VALUES ('tenant-b', 'Tenant B', CURRENT_TIMESTAMP)");
    expect(() =>
      sqlite.exec(`
        INSERT INTO report_warning (
          tenant_id, report_id, warning_index, code, path, message
        ) VALUES ('tenant-b', 1, 0, 'example', NULL, 'Must not cross tenants')
      `),
    ).toThrow("FOREIGN KEY constraint failed");
  });
});

describe("failure report applied schema", () => {
  it("enforces the tenant-inclusive foreign key and supports redacted correlation reads", async () => {
    sqlite = migratedDatabase();
    sqlite.exec(`
      INSERT INTO tenant VALUES
        ('tenant-a', 'Tenant A', CURRENT_TIMESTAMP),
        ('tenant-b', 'Tenant B', CURRENT_TIMESTAMP);
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, period_start, period_end, r2_key,
        schema_generation, received_at, record_count
      ) VALUES
        (41, 'tenant-a', 'dmarc-aggregate', NULL, 'receiver.example.invalid',
          'aggregate-1', 'example.invalid', 1, 2,
          'raw/dmarc-aggregate/2026-08-18/aggregate.xml', 'rfc9990',
          '2026-08-18T00:00:00.000Z', 1),
        (42, 'tenant-a', 'dmarc-aggregate', NULL, 'receiver.example.invalid',
          'aggregate-2', 'EXAMPLE.INVALID', 2, 3,
          'raw/dmarc-aggregate/2026-08-18/aggregate-2.xml', 'rfc9990',
          '2026-08-18T00:30:00.000Z', 2),
        (77, 'tenant-a', 'dmarc-failure', NULL, 'receiver.example.invalid',
          'failure-1', 'example.invalid', 3, 3,
          'raw/dmarc-failure/2026-08-18/failure.eml', 'rfc9991',
          '2026-08-18T01:00:00.000Z', 1);
      INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      ) VALUES (
        1, 'tenant-a', 41, '192.0.2.8', 99, 'none', 'pass', 'fail',
        'example.invalid'
      ), (
        2, 'tenant-a', 42, '192.0.2.8', 7, 'none', 'pass', 'fail',
        'example.invalid'
      ), (
        3, 'tenant-a', 42, '192.0.2.8', 5, 'none', 'pass', 'fail',
        'example.invalid'
      );
      INSERT INTO dmarc_failure_report (
        tenant_id, report_id, feedback_type, auth_failure,
        reported_domain, source_ip, original_mail_from_domain,
        original_rcpt_to_domain, schema_generation
      ) VALUES (
        'tenant-a', 77, 'auth-failure', '["dmarc"]', 'Example.Invalid',
        '192.0.2.8', 'sender.example.invalid', 'recipient.example.invalid',
        'rfc9991'
      );
    `);

    const repository = createD1ReportsFeatureRepository(database(sqlite));
    const reports = await repository.listFailureReports("tenant-a", "example.invalid", 10);
    const detail = await repository.findFailureReport("tenant-a", 77);

    expect(reports[0]).toMatchObject({
      id: 77,
      aggregateCorrelation: {
        state: "matched",
        reportId: 42,
        messageCount: 12,
      },
      originalMailFrom: { state: "redacted" },
    });
    expect(detail).toMatchObject({
      id: 77,
      aggregateCorrelation: {
        state: "matched",
        reportId: 42,
        messageCount: 12,
      },
    });
    expect(JSON.stringify(reports)).not.toContain("@");
    expect(() =>
      sqlite.exec(`
        INSERT INTO dmarc_failure_report (
          tenant_id, report_id, feedback_type, auth_failure,
          schema_generation
        ) VALUES ('tenant-b', 77, 'auth-failure', '["dmarc"]', 'rfc9991')
      `),
    ).toThrow("FOREIGN KEY constraint failed");
  });
});

describe("report chart and alignment filtering", () => {
  it("scopes source volume, alignment observations, and evidence availability by reporter and period", async () => {
    sqlite = migratedDatabase();
    sqlite.exec(`
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, period_start, period_end, r2_key,
        schema_generation, received_at, record_count
      ) VALUES
        (10, 'default', 'dmarc-aggregate', 'Reporter Alpha', 'alpha@example.invalid',
          'agg-alpha', 'example.invalid', 100, 200,
          'raw/dmarc-aggregate/2026-08-17/alpha.xml', 'rfc9990',
          '2026-08-17T00:00:00.000Z', 1),
        (11, 'default', 'dmarc-aggregate', 'Reporter Beta', 'beta@example.invalid',
          'agg-beta', 'example.invalid', 300, 400,
          'raw/dmarc-aggregate/2026-08-19/beta.xml', 'rfc9990',
          '2026-08-19T00:00:00.000Z', 1),
        (12, 'default', 'tlsrpt', 'Reporter Alpha', 'alpha@example.invalid',
          'tls-alpha', 'example.invalid', 100, 200,
          'raw/tlsrpt/2026-08-17/alpha.json', 'rfc8460',
          '2026-08-17T01:00:00.000Z', 1);
      INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      ) VALUES
        (101, 'default', 10, '192.0.2.10', 10, 'none', 'pass', 'pass', 'example.invalid'),
        (102, 'default', 11, '192.0.2.20', 25, 'reject', 'fail', 'fail', 'example.invalid');
      INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result, human_result)
      VALUES
        ('default', 101, 'example.invalid', 's1', 'pass', NULL),
        ('default', 102, 'example.invalid', 's1', 'fail', NULL);
      INSERT INTO dmarc_auth_spf (tenant_id, dmarc_row_id, domain, scope, result)
      VALUES
        ('default', 101, 'example.invalid', 'mfrom', 'pass'),
        ('default', 102, 'example.invalid', 'mfrom', 'fail');
    `);

    const repository = createD1ReportsFeatureRepository(database(sqlite));

    const alphaVolume = await repository.getSourceVolume("default", "example.invalid", 10, {
      reporter: "alpha",
    });
    expect(alphaVolume.rows).toHaveLength(1);
    expect(alphaVolume.rows[0]).toMatchObject({
      sourceIp: "192.0.2.10",
      totalMessages: 10,
      passMessages: 10,
      failMessages: 0,
    });

    const laterVolume = await repository.getSourceVolume("default", "example.invalid", 10, {
      periodStart: 250,
      periodEnd: 450,
    });
    expect(laterVolume.rows).toHaveLength(1);
    expect(laterVolume.rows[0]).toMatchObject({
      sourceIp: "192.0.2.20",
      totalMessages: 25,
      passMessages: 0,
      failMessages: 25,
    });

    const alphaAlignment = await repository.listAlignmentObservations(
      "default",
      "example.invalid",
      10,
      { reporter: "alpha", periodStart: 150, periodEnd: 250 },
    );
    expect(alphaAlignment.map(({ sourceIp, count }) => ({ sourceIp, count }))).toEqual([
      { sourceIp: "192.0.2.10", count: 10 },
    ]);

    await expect(
      repository.getEvidenceAvailability("default", "example.invalid", {
        periodStart: 500,
        periodEnd: 600,
      }),
    ).resolves.toBe("never-received");
    await expect(
      repository.getEvidenceAvailability("default", "example.invalid", {
        reporter: "alpha",
        periodStart: 150,
        periodEnd: 250,
      }),
    ).resolves.toBe("available");
  });
});

function migration(name) {
  return readFileSync(new globalThis.URL(`../../../migrations/${name}`, import.meta.url), {
    encoding: "utf8",
  });
}

function database(connection) {
  return {
    prepare(sql) {
      const statement = connection.prepare(sql);
      let bindings = [];
      const adapter = {
        bind(...values) {
          bindings = values;
          return adapter;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings) });
        },
        run() {
          statement.run(...bindings);
          return Promise.resolve({});
        },
      };
      return adapter;
    },
  };
}
