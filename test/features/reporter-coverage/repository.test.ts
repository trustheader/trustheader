import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { receiptFixture } from "./receipt-fixture";

import type { TenantDatabase } from "../../../src/data/tenant";
import {
  createD1ReporterCoverageRepository,
  STOPPED_REPORTING_MIN_HOURS,
} from "../../../src/features/reporter-coverage/repository";

let sqlite: DatabaseSync | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

interface CapturedQuery {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

function database(
  rows: readonly Record<string, unknown>[],
  captures: CapturedQuery[],
): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}

function coverageRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    tenant_id: "tenant-a",
    reporter_org: "Example receiver",
    reporter_domain: "receiver.invalid",
    report_type: "dmarc-aggregate",
    first_received_at: "2026-08-01T00:00:00.000Z",
    last_received_at: "2026-08-20T00:00:00.000Z",
    received_report_count: 3,
    zero_volume_report_count: 1,
    cadence_hours: 24,
    last_live_received_at: "2026-08-20T00:00:00.000Z",
    authentic_count: 0,
    operator_count: 0,
    unassessed_count: 3,
    smtp_count: 3,
    http_count: 0,
    import_count: 0,
    unknown_count: 0,
    ...overrides,
  };
}

describe("reporter coverage repository", () => {
  it("does not infer stopped reporting from imports or unattributed historical receipts", async () => {
    const fixture = receiptFixture();
    try {
      const rows = await createD1ReporterCoverageRepository(fixture.database).listReporterCoverage(
        "tenant-a",
        "example.invalid",
        new Date("2026-08-25T00:00:00.000Z"),
      );
      for (const name of ["Imported receiver", "Unknown receiver"]) {
        expect(rows.find((row) => row.reporterName === name)).toMatchObject({
          status: "cadence-unavailable",
          cadenceHours: null,
          stoppedAfterHours: null,
        });
      }
      expect(
        fixture.sqlite
          .prepare("SELECT ingest_origin FROM ingest_receipt_event WHERE r2_key = 'unknown-1'")
          .get(),
      ).toMatchObject({ ingest_origin: "unknown" });
      expect(
        fixture.sqlite
          .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE r2_key = 'missing-1'")
          .get(),
      ).toMatchObject({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });
  it("uses report receipt history, excluding other tenants and excluded reports", async () => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        report_type TEXT NOT NULL,
        reporter_org TEXT,
        reporter_email TEXT NOT NULL,
        policy_domain TEXT NOT NULL,
        received_at TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        authenticity_effective_disposition TEXT,
        r2_key TEXT
      );
      CREATE TABLE report_authenticity_override (
        tenant_id TEXT NOT NULL,
        report_id INTEGER NOT NULL,
        override_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        commit_order INTEGER NOT NULL
      );
      CREATE TABLE ingest_receipt_event (
        tenant_id TEXT, r2_key TEXT, received_at TEXT, ingest_origin TEXT,
        UNIQUE (tenant_id, r2_key)
      );
      INSERT INTO ingest_receipt_event VALUES
        ('tenant-a', 'raw-1', '2026-08-18T00:00:00.000Z', 'smtp'),
        ('tenant-a', 'raw-2', '2026-08-19T00:00:00.000Z', 'smtp');
      INSERT INTO report VALUES
        (1, 'tenant-a', 'dmarc-aggregate', 'Example receiver', 'reports@receiver.invalid',
          'example.invalid', '2026-08-18T00:00:00.000Z', 4, NULL, 'raw-1'),
        (2, 'tenant-a', 'dmarc-aggregate', 'Example receiver', 'reports@receiver.invalid',
          'example.invalid', '2026-08-19T00:00:00.000Z', 0, NULL, 'raw-2'),
        (3, 'tenant-a', 'dmarc-aggregate', 'Example receiver', 'reports@receiver.invalid',
          'example.invalid', '2026-08-20T00:00:00.000Z', 7, 'exclude', 'raw-3'),
        (4, 'tenant-b', 'dmarc-aggregate', 'Other tenant', 'reports@other.invalid',
          'example.invalid', '2026-08-20T00:00:00.000Z', 9, NULL, 'raw-4'),
        (5, 'tenant-a', 'tlsrpt', NULL, 'reports@tls.invalid',
          'example.invalid', '2026-08-20T00:00:00.000Z', 2, NULL, 'raw-5');
    `);

    const repository = createD1ReporterCoverageRepository(sqliteDatabase(sqlite));

    await expect(
      repository.listReporterCoverage(
        "tenant-a",
        "example.invalid",
        new Date("2026-08-20T12:00:00.000Z"),
      ),
    ).resolves.toEqual([
      expect.objectContaining({
        reporterName: "tls.invalid",
        reportType: "tlsrpt",
        receivedReportCount: 1,
        zeroVolumeReportCount: 0,
        cadenceHours: null,
        status: "cadence-unavailable",
        inclusionOrigins: { "authentically-included": 0, "operator-included": 0, unassessed: 1 },
      }),
      expect.objectContaining({
        reporterName: "Example receiver",
        reportType: "dmarc-aggregate",
        receivedReportCount: 2,
        zeroVolumeReportCount: 1,
        cadenceHours: 24,
        status: "receiving",
        inclusionOrigins: { "authentically-included": 0, "operator-included": 0, unassessed: 2 },
      }),
    ]);
  });

  it("keeps reporter coverage tenant-scoped and derives a stopped-reporting gap from receipt cadence", async () => {
    const captures: CapturedQuery[] = [];
    const repository = createD1ReporterCoverageRepository(database([coverageRow()], captures));

    await expect(
      repository.listReporterCoverage(
        "tenant-a",
        "example.invalid",
        new Date("2026-08-25T00:00:00.000Z"),
      ),
    ).resolves.toEqual([
      {
        reporterName: "Example receiver",
        reportType: "dmarc-aggregate",
        firstReceivedAt: "2026-08-01T00:00:00.000Z",
        lastReceivedAt: "2026-08-20T00:00:00.000Z",
        receivedReportCount: 3,
        zeroVolumeReportCount: 1,
        cadenceHours: 24,
        timeSinceLastReceiptHours: 120,
        stoppedAfterHours: STOPPED_REPORTING_MIN_HOURS,
        status: "stopped-reporting",
        lastLiveReceivedAt: "2026-08-20T00:00:00.000Z",
        inclusionOrigins: { "authentically-included": 0, "operator-included": 0, unassessed: 3 },
        receiptOrigins: { smtp: 3, "http-tlsrpt": 0, "operator-upload": 0, unknown: 0 },
      },
    ]);

    expect(captures).toHaveLength(1);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[0]?.sql).toMatch(/WHERE\s+report\.tenant_id\s*=\s*\?/iu);
    expect(captures[0]?.sql).toContain("report_type IN ('dmarc-aggregate', 'tlsrpt')");
    expect(captures[0]?.sql).toContain("authenticity_effective_disposition");
  });

  it("does not invent a cadence or stopped state from one observed receipt", async () => {
    const repository = createD1ReporterCoverageRepository(
      database(
        [
          coverageRow({
            reporter_org: null,
            reporter_domain: "receiver.invalid",
            report_type: "tlsrpt",
            received_report_count: 1,
            zero_volume_report_count: 0,
            cadence_hours: null,
          }),
        ],
        [],
      ),
    );

    await expect(
      repository.listReporterCoverage(
        "tenant-a",
        "example.invalid",
        new Date("2026-09-20T00:00:00.000Z"),
      ),
    ).resolves.toMatchObject([
      {
        reporterName: "receiver.invalid",
        reportType: "tlsrpt",
        status: "cadence-unavailable",
        stoppedAfterHours: null,
      },
    ]);
  });

  it("fails closed when a query row belongs to another tenant", async () => {
    const repository = createD1ReporterCoverageRepository(
      database([coverageRow({ tenant_id: "tenant-b" })], []),
    );

    await expect(
      repository.listReporterCoverage(
        "tenant-a",
        "example.invalid",
        new Date("2026-08-25T00:00:00.000Z"),
      ),
    ).rejects.toThrow("tenant boundary");
  });
});

function sqliteDatabase(connection: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      const statement = connection.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const adapter = {
        bind(...values: unknown[]) {
          bindings = values as SQLInputValue[];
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
