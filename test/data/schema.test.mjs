import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { cleanupCandidate } from "../../src/data/domain-cleanup";
import { createD1ReportAuthorizationDnsRepository } from "../../src/dns/report-authorization-repository";
import { createReportAuthorizationDnsService } from "../../src/dns/report-authorization-service";
import {
  assertTenantScopedSql,
  DEFAULT_TENANT_ID,
  prepareTenantScoped,
  resolveDefaultTenantId,
} from "../../src/data/tenant";
import { migratedDatabase } from "../support/migrated-database";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationPath = join(repositoryRoot, "migrations", "0001_initial.sql");
const snapshotMigrationPath = join(repositoryRoot, "migrations", "0005_dns_snapshots.sql");
const cleanupMigrationPath = join(
  repositoryRoot,
  "migrations",
  "0006_dns_authorization_cleanup.sql",
);
const expectedTables = [
  "tenant",
  "monitored_domain",
  "report",
  "dmarc_row",
  "dmarc_auth_dkim",
  "dmarc_auth_spf",
  "dmarc_override",
  "tlsrpt_policy",
  "tlsrpt_failure",
  "source",
  "source_label",
  "assessment_run",
  "assessment_finding",
  "mta_sts_policy",
  "alert_rule",
  "alert_event",
];
const tenantScopedRelationships = [
  ["dmarc_row", "report", "report_id", "id"],
  ["dmarc_auth_dkim", "dmarc_row", "dmarc_row_id", "id"],
  ["dmarc_auth_spf", "dmarc_row", "dmarc_row_id", "id"],
  ["dmarc_override", "dmarc_row", "dmarc_row_id", "id"],
  ["tlsrpt_policy", "report", "report_id", "id"],
  ["tlsrpt_failure", "tlsrpt_policy", "tlsrpt_policy_id", "id"],
  ["source_label", "source", "source_ip", "ip"],
  ["assessment_finding", "assessment_run", "assessment_run_id", "id"],
  ["alert_event", "alert_rule", "alert_rule_id", "id"],
];

function readMigration() {
  return readFileSync(migrationPath, "utf8");
}

function databaseWithMigration() {
  const database = new DatabaseSync(":memory:");
  database.exec(readMigration());
  expect(database.prepare("PRAGMA foreign_keys").get()).toMatchObject({
    foreign_keys: 1,
  });
  return database;
}

function databaseWithAllMigrations() {
  const database = migratedDatabase();
  expect(database.prepare("PRAGMA foreign_keys").get()).toMatchObject({
    foreign_keys: 1,
  });
  return database;
}

function indexNames(database, table) {
  return database
    .prepare(`PRAGMA index_list(${table})`)
    .all()
    .map((index) => index.name);
}

function indexColumns(database, table) {
  return database
    .prepare(`PRAGMA index_list(${table})`)
    .all()
    .filter((index) => index.unique === 1)
    .map((index) =>
      database
        .prepare(`PRAGMA index_info(${index.name})`)
        .all()
        .map((column) => column.name),
    );
}

function hasTenantScopedForeignKey(database, childTable, parentTable, childColumn, parentColumn) {
  const foreignKeys = new Map();

  for (const row of database.prepare(`PRAGMA foreign_key_list(${childTable})`).all()) {
    const columns = foreignKeys.get(row.id) ?? [];
    columns.push(row);
    foreignKeys.set(row.id, columns);
  }

  return [...foreignKeys.values()].some(
    (columns) =>
      columns.every((column) => column.table === parentTable) &&
      columns.some((column) => column.from === "tenant_id" && column.to === "tenant_id") &&
      columns.some((column) => column.from === childColumn && column.to === parentColumn),
  );
}

describe("initial D1 migration", () => {
  it("creates every contracted table with a non-null tenant key", () => {
    const database = databaseWithMigration();

    try {
      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => row.name);

      expect(tables).toEqual(expect.arrayContaining(expectedTables));

      for (const table of expectedTables) {
        const tenantColumn = database
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .find((column) => column.name === "tenant_id");

        expect(tenantColumn).toMatchObject({ notnull: 1 });
      }
    } finally {
      database.close();
    }
  });

  it("enforces tenant-inclusive child relationships and parent keys", () => {
    const database = databaseWithMigration();

    try {
      for (const relationship of tenantScopedRelationships) {
        expect(hasTenantScopedForeignKey(database, ...relationship)).toBe(true);
      }

      for (const table of [
        "report",
        "dmarc_row",
        "tlsrpt_policy",
        "assessment_run",
        "alert_rule",
      ]) {
        expect(indexColumns(database, table)).toContainEqual(["tenant_id", "id"]);
      }
      expect(indexColumns(database, "source")).toContainEqual(["tenant_id", "ip"]);
    } finally {
      database.close();
    }
  });

  it("rejects cross-tenant child references", () => {
    const database = databaseWithMigration();

    try {
      database.exec(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00Z'), ('tenant-b', 'B', '2026-01-01T00:00:00Z');",
      );
      database.exec(`
        INSERT INTO report (
          tenant_id, report_type, reporter_email, external_report_id, policy_domain,
          period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) VALUES (
          'tenant-a', 'dmarc-aggregate', 'reporter@example.invalid', 'report-1', 'example.invalid',
          1, 2, 'raw/dmarc-aggregate/2026-01-01/01H00000000000000000000000.xml', 'rfc9990',
          '2026-01-01T00:00:00Z', 1
        );
      `);

      expect(() =>
        database.exec(`
          INSERT INTO dmarc_row (
            tenant_id, report_id, source_ip, count, disposition, dkim_evaluated,
            spf_evaluated, header_from, envelope_from, envelope_to
          ) VALUES (
            'tenant-b', 1, '192.0.2.1', 1, 'none', 'pass', 'pass',
            'example.invalid', NULL, NULL
          );
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it("enforces the frozen report dedupe key", () => {
    const database = databaseWithMigration();
    const report = `
      INSERT INTO report (
        tenant_id, report_type, reporter_email, external_report_id, policy_domain,
        period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (
        'default', 'dmarc-aggregate', 'reporter@example.invalid', 'reused-id', 'example.invalid',
        1, 2, 'raw/dmarc-aggregate/2026-01-01/01H00000000000000000000000.xml', 'rfc9990',
        '2026-01-01T00:00:00Z', 1
      );
    `;

    try {
      database.exec(report);
      expect(() => database.exec(report)).toThrow();
    } finally {
      database.close();
    }
  });

  it("creates indexes for each contracted read pattern", () => {
    const database = databaseWithMigration();

    try {
      expect(indexNames(database, "report")).toEqual(
        expect.arrayContaining([
          "report_by_tenant_domain_received_at",
          "report_by_tenant_received_at",
        ]),
      );
      expect(indexNames(database, "dmarc_row")).toEqual(
        expect.arrayContaining(["dmarc_row_by_tenant_report", "dmarc_row_by_tenant_source_ip"]),
      );
      expect(indexNames(database, "dmarc_auth_dkim")).toContain("dmarc_auth_dkim_by_tenant_row");
      expect(indexNames(database, "dmarc_auth_spf")).toContain("dmarc_auth_spf_by_tenant_row");
      expect(indexNames(database, "dmarc_override")).toContain("dmarc_override_by_tenant_row");
      expect(indexNames(database, "tlsrpt_policy")).toContain("tlsrpt_policy_by_tenant_report");
      expect(indexNames(database, "tlsrpt_failure")).toContain("tlsrpt_failure_by_tenant_policy");
      expect(indexNames(database, "source")).toContain("source_by_tenant_last_seen");
      expect(indexNames(database, "assessment_run")).toContain(
        "assessment_run_by_tenant_domain_started_at",
      );
      expect(indexNames(database, "assessment_finding")).toContain(
        "assessment_finding_by_tenant_run",
      );
      expect(indexNames(database, "alert_event")).toEqual(
        expect.arrayContaining([
          "alert_event_by_tenant_domain_created_at",
          "alert_event_by_tenant_rule",
        ]),
      );
    } finally {
      database.close();
    }
  });

  it("is safe to apply repeatedly and seeds the default tenant once", () => {
    const database = new DatabaseSync(":memory:");

    try {
      database.exec(readMigration());
      database.exec(readMigration());

      expect(
        database.prepare("SELECT COUNT(*) AS count FROM tenant WHERE tenant_id = 'default'").get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it("adds the tenant and archive-key lookup used by diagnostics", () => {
    const database = databaseWithAllMigrations();

    try {
      expect(indexNames(database, "report")).toContain("report_by_tenant_r2_key");
      expect(
        database
          .prepare("PRAGMA index_info(report_by_tenant_r2_key)")
          .all()
          .map((column) => column.name),
      ).toEqual(["tenant_id", "r2_key"]);
    } finally {
      database.close();
    }
  });

  it("applies the failure-report and MTA-STS history migrations with tenant-scoped relationships", () => {
    const database = databaseWithAllMigrations();

    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-20T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO report
          (tenant_id, report_type, reporter_email, external_report_id,
           policy_domain, period_start, period_end, r2_key,
           schema_generation, received_at, record_count)
        VALUES ('default', 'dmarc-failure', 'reporter@example.invalid',
                'failure-1', 'example.invalid', 1, 2,
                'raw/dmarc-failure/2026-08-20/synthetic.eml', 'rfc9991',
                '2026-08-20T00:00:00Z', 1);
        INSERT INTO dmarc_failure_report
          (tenant_id, report_id, feedback_type, auth_failure,
           reported_domain, source_ip, schema_generation)
        VALUES ('default', 1, 'auth-failure', '["dmarc"]',
                'example.invalid', '192.0.2.1', 'rfc9991');
        INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
           created_at, published_at)
        VALUES ('default', 'example.invalid', 'Version1', 'testing',
                '["mx.example.invalid"]', 1209600,
                'version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 1209600\r\n',
                '2026-08-20T00:00:00Z', NULL);
      `);

      expect(
        hasTenantScopedForeignKey(database, "dmarc_failure_report", "report", "report_id", "id"),
      ).toBe(true);
      expect(
        hasTenantScopedForeignKey(
          database,
          "mta_sts_policy_version",
          "monitored_domain",
          "domain",
          "domain",
        ),
      ).toBe(true);
      expect(
        database.prepare("SELECT feedback_type, source_ip FROM dmarc_failure_report").get(),
      ).toEqual({ feedback_type: "auth-failure", source_ip: "192.0.2.1" });
      expect(() =>
        database.exec(`
          INSERT INTO mta_sts_policy_version
            (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
             created_at, published_at)
          VALUES ('default', 'example.invalid', 'not-valid!', 'testing',
                  '[]', 1, 'invalid', '2026-08-20T00:00:01Z', NULL);
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it("purges failure-report overrides with the parent while keeping other overrides append-only", () => {
    const database = databaseWithAllMigrations();

    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-20T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO report
          (tenant_id, id, report_type, reporter_email, external_report_id,
           policy_domain, period_start, period_end, r2_key,
           schema_generation, received_at, record_count)
        VALUES
          ('default', 1, 'dmarc-failure', 'reporter@example.invalid',
           'failure-1', 'example.invalid', 1, 2,
           'raw/dmarc-failure/2026-08-20/synthetic.eml', 'rfc9991',
           '2026-08-20T00:00:00Z', 1),
          ('default', 2, 'dmarc-aggregate', 'reporter@example.invalid',
           'aggregate-1', 'example.invalid', 1, 2,
           'raw/dmarc-aggregate/2026-08-20/synthetic.xml', 'rfc9990',
           '2026-08-20T00:00:00Z', 1);
        INSERT INTO dmarc_failure_report
          (tenant_id, report_id, feedback_type, auth_failure,
           reported_domain, schema_generation)
        VALUES ('default', 1, 'auth-failure', '["dmarc"]',
                'example.invalid', 'rfc9991');
        INSERT INTO report_authenticity_override
          (tenant_id, report_id, override_id, decision, reason, actor, at,
           commit_order)
        VALUES
          ('default', 1, 'failure-override', 'exclude', 'Synthetic reason',
           'operator@example.invalid', '2026-08-20T00:00:00Z', 1),
          ('default', 2, 'aggregate-override', 'exclude', 'Synthetic reason',
           'operator@example.invalid', '2026-08-20T00:00:00Z', 1);
      `);

      expect(() =>
        database.exec(`
          DELETE FROM report_authenticity_override
          WHERE tenant_id = 'default' AND report_id = 2;
        `),
      ).toThrow("report authenticity overrides are append-only");
      expect(() =>
        database.exec(`
          DELETE FROM report_authenticity_override
          WHERE tenant_id = 'default' AND report_id = 1;
        `),
      ).toThrow("report authenticity overrides are append-only");

      database.exec(`
        DELETE FROM report
        WHERE tenant_id = 'default' AND id = 1;
      `);

      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM report_authenticity_override WHERE report_id = 1")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM dmarc_failure_report WHERE report_id = 1")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM report_authenticity_override WHERE report_id = 2")
          .get(),
      ).toEqual({ count: 1 });
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM failure_report_purge_authorization").get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("blocks late report and triage writes after a failure-sensitive raw object is purged", () => {
    const database = databaseWithAllMigrations();

    try {
      database.exec(`
        INSERT INTO failure_report_purge_tombstone (tenant_id, r2_key)
        VALUES ('default', 'raw/dmarc-failure/2026-08-20/purged.eml');
      `);

      expect(() =>
        database.exec(`
          INSERT INTO report
            (tenant_id, report_type, reporter_email, external_report_id,
             policy_domain, period_start, period_end, r2_key,
             schema_generation, received_at, record_count)
          VALUES ('default', 'dmarc-failure', 'reporter@example.invalid',
                  'late-failure', 'example.invalid', 1, 2,
                  'raw/dmarc-failure/2026-08-20/purged.eml', 'rfc9991',
                  '2026-08-20T00:00:00Z', 1);
        `),
      ).toThrow("failure-sensitive raw object was purged");

      expect(() =>
        database.exec(`
          INSERT INTO ingest_triage (
            tenant_id, r2_key, kind, report_type_hint, detected_report_type,
            requested_report_type, attachment_index, attachment_filename,
            attachment_content_type, envelope_from, envelope_to, message_id,
            received_at, raw_size, sha256, error_code, error_detail,
            attempt_count, reprocess_status, first_seen_at, last_seen_at,
            resolved_at
          ) VALUES (
            'default', 'raw/dmarc-failure/2026-08-20/purged.eml', 'malformed',
            'dmarc-failure', 'dmarc-failure', NULL, 0, NULL, NULL,
            'sender.example.invalid', 'recipient.example.invalid', NULL,
            '2026-08-20T00:00:00Z', 1,
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'late-write', 'Synthetic detail', 1, 'pending',
            '2026-08-20T00:00:00Z', '2026-08-20T00:00:00Z', NULL
          );
        `),
      ).toThrow("failure-sensitive raw object was purged");
    } finally {
      database.close();
    }
  });

  it("applies the snapshot migration after the baseline and cascades only derived snapshots on domain removal", () => {
    const database = databaseWithAllMigrations();

    try {
      expect(readFileSync(snapshotMigrationPath, "utf8")).toContain("domain_dns_snapshot_record");
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-19T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO domain_dns_snapshot
          (tenant_id, id, domain, observed_at, trigger)
        VALUES ('default', 'snapshot-a', 'example.invalid',
                '2026-08-19T00:00:00Z', 'scheduled');
        INSERT INTO domain_dns_snapshot_record
          (tenant_id, snapshot_id, record_kind, lookup_name, record_type,
           selector_key, answer_index, state, value, preference, error_code)
        VALUES ('default', 'snapshot-a', 'dmarc', '_dmarc.example.invalid',
                'TXT', '', 0, 'present', '"v=DMARC1; p=none"', NULL, NULL);
        INSERT INTO assessment_run
          (tenant_id, domain, started_at, finished_at, score, grade)
        VALUES ('default', 'example.invalid', '2026-08-19T00:00:00Z',
                '2026-08-19T00:01:00Z', 100, 'A');
      `);

      database.exec(
        "DELETE FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'example.invalid'",
      );

      expect(database.prepare("SELECT id FROM domain_dns_snapshot").all()).toEqual([]);
      expect(database.prepare("SELECT snapshot_id FROM domain_dns_snapshot_record").all()).toEqual(
        [],
      );
      expect(
        database.prepare("SELECT tenant_id FROM tenant WHERE tenant_id = 'default'").all(),
      ).toEqual([{ tenant_id: "default" }]);
      expect(
        database.prepare("SELECT domain FROM assessment_run WHERE tenant_id = 'default'").all(),
      ).toEqual([{ domain: "example.invalid" }]);
    } finally {
      database.close();
    }
  });

  it("keeps durable authorization cleanup candidates after monitored-domain removal", () => {
    const database = databaseWithAllMigrations();

    try {
      expect(readFileSync(cleanupMigrationPath, "utf8")).toContain("dns_authorization_cleanup");
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'other.invalid', '2026-08-19T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO dns_authorization_cleanup
          (tenant_id, record_name, record_value, policy_domain,
           reporting_domain, status,
           attempt_count, next_attempt_at, last_error, created_at, updated_at,
           completed_at)
        VALUES ('default',
                'other.invalid._report._dmarc.reports.example.invalid',
                'v=DMARC1;', 'other.invalid', 'reports.example.invalid',
                'pending', 0, '2026-08-19T00:00:00Z', NULL,
                '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z', NULL);
        DELETE FROM monitored_domain
          WHERE tenant_id = 'default' AND domain = 'other.invalid';
      `);

      expect(
        database
          .prepare(
            `SELECT status, attempt_count FROM dns_authorization_cleanup
             WHERE record_name = 'other.invalid._report._dmarc.reports.example.invalid'`,
          )
          .all(),
      ).toEqual([{ status: "pending", attempt_count: 0 }]);
    } finally {
      database.close();
    }
  });

  it.each([
    ["deleted", "completed"],
    ["already-absent", "completed"],
    ["failed", "retrying"],
    ["shared", "retained"],
  ])(
    "records %s authorization cleanup as %s against the applied schema",
    async (outcome, status) => {
      const database = databaseWithAllMigrations();

      try {
        const candidate = cleanupCandidate({
          recordName: "other.invalid._report._dmarc.reports.example.invalid",
          recordValue: "v=DMARC1;",
          policyDomain: "other.invalid",
          reportingDomain: "reports.example.invalid",
          now: "2026-08-19T00:00:00Z",
        });
        database
          .prepare(
            `INSERT INTO dns_authorization_cleanup
             (tenant_id, record_name, record_value, policy_domain,
              reporting_domain, status, attempt_count, next_attempt_at,
              last_error, created_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?, NULL)`,
          )
          .run(
            "default",
            candidate.recordName,
            candidate.recordValue,
            candidate.policyDomain,
            candidate.reportingDomain,
            candidate.nextAttemptAt,
            candidate.createdAt,
            candidate.updatedAt,
          );
        if (outcome === "shared") {
          database.exec(`
          INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-b', 'B', '2026-08-19T00:00:00Z');
          INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES ('tenant-b', 'other.invalid', '2026-08-19T00:00:00Z', 'central', 'synthetic-token', 0);
        `);
        }
        const now = "2026-08-19T00:01:00.000Z";
        const repository = createD1ReportAuthorizationDnsRepository(
          {
            prepare(sql) {
              return {
                bind(...values) {
                  return {
                    all() {
                      return Promise.resolve({ results: database.prepare(sql).all(...values) });
                    },
                    run() {
                      database.prepare(sql).run(...values);
                      return Promise.resolve();
                    },
                  };
                },
              };
            },
          },
          () => new Date(now),
        );
        const remove = vi.fn(() => Promise.resolve({ status: outcome }));
        const service = createReportAuthorizationDnsService({
          tenantId: "default",
          reportingDomain: candidate.reportingDomain,
          repository,
          publisher: { remove, publish: vi.fn() },
        });
        await expect(service.processDue()).resolves.toEqual({
          processed: 1,
          unavailable: outcome === "failed" ? 1 : 0,
        });
        if (outcome === "shared") expect(remove).not.toHaveBeenCalled();
        else expect(remove.mock.calls).toEqual([[candidate.recordName, candidate.recordValue]]);

        expect(
          database
            .prepare(
              `SELECT status, completed_at, updated_at, attempt_count, next_attempt_at, last_error FROM dns_authorization_cleanup
             WHERE tenant_id = 'default' AND record_name = ?`,
            )
            .get(candidate.recordName),
        ).toEqual({
          status,
          completed_at: status === "retrying" ? null : now,
          updated_at: now,
          attempt_count: status === "retrying" ? 1 : 0,
          next_attempt_at:
            status === "retrying" ? "2026-08-19T00:02:00.000Z" : candidate.nextAttemptAt,
          last_error: status === "retrying" ? "provider-delete-failed" : null,
        });
      } finally {
        database.close();
      }
    },
  );

  it("resets a re-removed authorization record from retrying to pending", () => {
    const database = databaseWithAllMigrations();

    try {
      database.exec(`
        INSERT INTO dns_authorization_cleanup
          (tenant_id, record_name, record_value, policy_domain,
           reporting_domain, status,
           attempt_count, next_attempt_at, last_error, created_at, updated_at,
           completed_at)
        VALUES ('default',
                'other.invalid._report._dmarc.reports.example.invalid',
                'v=DMARC1;', 'other.invalid', 'reports.example.invalid',
                'retrying', 4, '2026-08-20T00:00:00Z', 'provider-delete-failed',
                '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z', NULL);
        INSERT INTO dns_authorization_cleanup
          (tenant_id, record_name, record_value, policy_domain,
           reporting_domain, status,
           attempt_count, next_attempt_at, last_error, created_at, updated_at,
           completed_at)
        VALUES ('default',
                'other.invalid._report._dmarc.reports.example.invalid',
                'v=DMARC1;', 'other.invalid', 'reports.example.invalid',
                'pending', 0, '2026-08-21T00:00:00Z', NULL,
                '2026-08-19T00:00:00Z', '2026-08-21T00:00:00Z', NULL)
        ON CONFLICT (tenant_id, record_name, record_value) DO UPDATE SET
          policy_domain = excluded.policy_domain,
          reporting_domain = excluded.reporting_domain,
          status = 'pending',
          attempt_count = 0,
          next_attempt_at = excluded.next_attempt_at,
          last_error = NULL,
          updated_at = excluded.updated_at,
          completed_at = NULL;
      `);

      expect(
        database
          .prepare(
            `SELECT status, attempt_count, next_attempt_at, last_error
             FROM dns_authorization_cleanup`,
          )
          .all(),
      ).toEqual([
        {
          status: "pending",
          attempt_count: 0,
          next_attempt_at: "2026-08-21T00:00:00Z",
          last_error: null,
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("records only named unavailable or skipped registration refresh outcomes", () => {
    const database = databaseWithAllMigrations();

    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-28T00:00:00Z',
                'central', 'synthetic-token', 1);
        INSERT INTO registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)
        VALUES ('default', 'example.invalid', 'unavailable', '2026-08-28T00:00:00Z');
      `);

      expect(
        database
          .prepare(
            "SELECT outcome, recorded_at FROM registration_refresh_outcome WHERE tenant_id = 'default' AND domain = 'example.invalid'",
          )
          .get(),
      ).toEqual({ outcome: "unavailable", recorded_at: "2026-08-28T00:00:00Z" });
      expect(() =>
        database.exec(`
          INSERT INTO registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)
          VALUES ('default', 'example.invalid', 'complete', '2026-08-28T00:00:00Z');
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

describe("tenant-scoped data access", () => {
  it("defaults configurable tenant selection to the frozen default identifier", () => {
    expect(DEFAULT_TENANT_ID).toBe("default");
    expect(resolveDefaultTenantId()).toBe("default");
    expect(resolveDefaultTenantId("configured-tenant")).toBe("configured-tenant");
  });

  it("binds the tenant first and refuses an empty tenant", () => {
    const bindings = [];
    const database = { prepare: () => ({ bind: (...values) => bindings.push(values) }) };
    const sql = "SELECT id FROM report WHERE tenant_id = ? AND id = ?";
    prepareTenantScoped(database, "tenant-a", sql, [42]);
    expect(bindings).toEqual([["tenant-a", 42]]);
    expect(() => prepareTenantScoped(database, " ", sql, [42])).toThrow("tenant_id");
    expect(bindings).toHaveLength(1);
  });

  it("rejects an unscoped statement and forbids direct D1 prepare calls outside the scope guard", () => {
    expect(() => assertTenantScopedSql("SELECT id FROM report")).toThrow("tenant_id");
    expect(() => assertTenantScopedSql("SELECT tenant_id FROM report")).toThrow("tenant_id");
    expect(() => assertTenantScopedSql("UPDATE report SET tenant_id = ? WHERE id = ?")).toThrow(
      "tenant_id",
    );
    expect(() => assertTenantScopedSql("SELECT id FROM report WHERE tenant_id = ?")).not.toThrow();

    const dataDirectory = join(repositoryRoot, "src", "data");
    const sourceFiles = readdirSync(dataDirectory, { recursive: true })
      .filter((entry) => entry.endsWith(".ts"))
      .map((entry) => join(dataDirectory, entry));
    const sources = sourceFiles.map((path) => ({
      path,
      content: readFileSync(path, "utf8"),
    }));
    const source = sources.map((item) => item.content).join("\n");
    const directPrepareCalls = [...source.matchAll(/\.prepare\(/g)];
    const queryStrings = sources.flatMap(({ path, content }) =>
      [...content.matchAll(/`([\s\S]*?)`/g)]
        .map((match) => ({ path, query: match[1] }))
        .filter(({ query }) => /\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(query)),
    );

    expect(directPrepareCalls).toHaveLength(1);
    expect(queryStrings).not.toHaveLength(0);
    for (const { path, query } of queryStrings) {
      expect(() => assertTenantScopedSql(query), path).not.toThrow();
    }
  });
});
