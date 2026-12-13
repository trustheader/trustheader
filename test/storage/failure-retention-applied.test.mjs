import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it } from "vitest";

import { expireFailureReports, purgeFailureReport } from "../../src/storage/failure-retention.ts";

let sqlite;

afterEach(() => sqlite?.close());

it("completely purges one failure report from raw and every applied derived store", async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0001_initial.sql",
    "0002_ingest_triage.sql",
    "0003_report_discovery_method.sql",
    "0004_coordination.sql",
    "0005_dns_snapshots.sql",
    "0006_dns_authorization_cleanup.sql",
    "0008_alerting.sql",
    "0009_source_decisions.sql",
    "0010_alerting_state.sql",
    "0011_report_evidence.sql",
    "0012_wave9.sql",
    "0013_failure_reports.sql",
    "0023_ingest_receipt_events.sql",
    "0030_resolved_archive_retention.sql",
  ]) {
    sqlite.exec(migration(name));
  }
  sqlite.exec(`
    INSERT INTO tenant VALUES ('tenant-a', 'Tenant A', CURRENT_TIMESTAMP);
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count
    ) VALUES (
      77, 'tenant-a', 'dmarc-failure', NULL, 'receiver.example.invalid',
      'failure-1', 'example.invalid', 1, 1,
      'raw/dmarc-failure/2026-08-01/failure.eml', 'rfc9991',
      '2026-08-01T00:00:00.000Z', 1
    );
    INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, reported_domain,
      schema_generation
    ) VALUES (
      'tenant-a', 77, 'auth-failure', '["dmarc"]', 'example.invalid',
      'rfc9991'
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count
    ) VALUES (
      78, 'tenant-a', 'dmarc-failure', NULL, 'receiver.example.invalid',
      'failure-2', 'example.invalid', 2, 2,
      'raw/dmarc-failure/2026-08-02/other.eml', 'rfc9991',
      '2026-08-02T00:00:00.000Z', 1
    );
    INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, reported_domain,
      schema_generation
    ) VALUES (
      'tenant-a', 78, 'auth-failure', '[]', 'example.invalid',
      'rfc9991'
    );
    INSERT INTO ingest_receipt_event (
      id, tenant_id, r2_key, reporter_domain, received_at
    ) VALUES (
      1, 'tenant-a', 'raw/dmarc-failure/2026-08-01/failure.eml',
      'receiver.example.invalid', '2026-08-01T00:00:00.000Z'
    );
    INSERT INTO report_warning VALUES (
      'tenant-a', 77, 0, 'pre-rfc9991-field',
      'message/feedback-report/identity-alignment',
      'An RFC 9991 feedback field is absent.'
    );
    INSERT INTO report_authenticity_reason VALUES (
      'tenant-a', 77, 0, 'unknown-provenance', 'unknown',
      'Receipt evidence was unavailable.'
    );
    INSERT INTO report_authenticity_replay VALUES (
      'tenant-a', 77, 'pending', NULL, '2026-08-01T00:00:01.000Z'
    );
    INSERT INTO report_authenticity_override VALUES (
      'tenant-a', 77, 'override-1', 'exclude', 'Synthetic reason',
      'operator@example.invalid', '2026-08-01T00:00:02.000Z'
    );
    INSERT INTO ingest_triage (
      tenant_id, r2_key, kind, report_type_hint, detected_report_type,
      requested_report_type, attachment_index, attachment_filename,
      attachment_content_type, envelope_from, envelope_to, message_id,
      received_at, raw_size, sha256, error_code, error_detail, attempt_count,
      reprocess_status, first_seen_at, last_seen_at, resolved_at
    ) VALUES (
      'tenant-a', 'raw/dmarc-failure/2026-08-01/failure.eml', 'malformed',
      'dmarc-failure', 'dmarc-failure', NULL, 0, NULL, NULL,
      'receiver.example.invalid', 'example.invalid', NULL,
      '2026-08-01T00:00:00.000Z', 1,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'failure-parse-failed', 'Synthetic failure', 1, 'resolved',
      '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z',
      '2026-08-01T00:00:00.000Z'
    );
  `);

  const deleted = [];
  await expect(
    purgeFailureReport({
      database: database(sqlite),
      archive: {
        delete(key) {
          deleted.push(key);
          return Promise.resolve();
        },
      },
      tenantId: "tenant-a",
      reportId: 77,
    }),
  ).resolves.toEqual({ status: "purged", reportId: 77 });

  expect(deleted).toEqual(["raw/dmarc-failure/2026-08-01/failure.eml"]);
  expect(
    sqlite
      .prepare(
        `SELECT raw_deleted_at FROM ingest_receipt_event
         WHERE tenant_id = ? AND r2_key = ?`,
      )
      .get("tenant-a", "raw/dmarc-failure/2026-08-01/failure.eml").raw_deleted_at,
  ).toEqual(expect.any(String));
  for (const table of [
    "report_warning",
    "report_authenticity_reason",
    "report_authenticity_replay",
    "report_authenticity_override",
    "ingest_triage",
  ]) {
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  }
  expect(sqlite.prepare("SELECT id FROM report ORDER BY id").all()).toEqual([{ id: 78 }]);
  expect(
    sqlite.prepare("SELECT report_id FROM dmarc_failure_report ORDER BY report_id").all(),
  ).toEqual([{ report_id: 78 }]);
  expect(
    sqlite.prepare(`SELECT tenant_id, r2_key FROM failure_report_purge_tombstone`).get(),
  ).toEqual({
    tenant_id: "tenant-a",
    r2_key: "raw/dmarc-failure/2026-08-01/failure.eml",
  });
  expect(() =>
    sqlite.exec(`
      INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, period_start, period_end, r2_key,
        schema_generation, received_at, record_count
      ) VALUES (
        79, 'tenant-a', 'dmarc-failure', NULL, 'receiver.example.invalid',
        'late-failure', 'example.invalid', 1, 1,
        'raw/dmarc-failure/2026-08-01/failure.eml', 'rfc9991',
        '2026-08-01T00:00:03.000Z', 1
      );
    `),
  ).toThrow("failure-sensitive raw object was purged");
});

it("expires a failure report received exactly at the retention cutoff", async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0001_initial.sql",
    "0002_ingest_triage.sql",
    "0003_report_discovery_method.sql",
    "0004_coordination.sql",
    "0005_dns_snapshots.sql",
    "0006_dns_authorization_cleanup.sql",
    "0008_alerting.sql",
    "0009_source_decisions.sql",
    "0010_alerting_state.sql",
    "0011_report_evidence.sql",
    "0012_wave9.sql",
    "0013_failure_reports.sql",
    "0023_ingest_receipt_events.sql",
    "0030_resolved_archive_retention.sql",
  ]) {
    sqlite.exec(migration(name));
  }
  sqlite.exec(`
    INSERT INTO tenant VALUES ('tenant-a', 'Tenant A', CURRENT_TIMESTAMP);
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count
    ) VALUES (
      78, 'tenant-a', 'dmarc-failure', NULL, 'receiver.example.invalid',
      'failure-cutoff', 'example.invalid', 1, 1,
      'raw/dmarc-failure/2026-08-01/cutoff.eml', 'rfc9991',
      '2026-08-01T00:00:00.000Z', 1
    );
    INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, reported_domain,
      schema_generation
    ) VALUES (
      'tenant-a', 78, 'auth-failure', '["dmarc"]', 'example.invalid',
      'rfc9991'
    );
  `);

  const deleted = [];
  await expect(
    expireFailureReports({
      database: database(sqlite),
      archive: {
        delete(key) {
          deleted.push(key);
          return Promise.resolve();
        },
      },
      tenantId: "tenant-a",
      now: new Date("2026-08-08T00:00:00.000Z"),
      retentionDays: 7,
    }),
  ).resolves.toEqual({
    purgedReportIds: [78],
    triageArchiveTargets: [],
    hasMore: false,
  });
  expect(deleted).toEqual(["raw/dmarc-failure/2026-08-01/cutoff.eml"]);
});

it("purges only tenant-scoped expired failure-triage archives", async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0001_initial.sql",
    "0002_ingest_triage.sql",
    "0003_report_discovery_method.sql",
    "0004_coordination.sql",
    "0005_dns_snapshots.sql",
    "0006_dns_authorization_cleanup.sql",
    "0008_alerting.sql",
    "0009_source_decisions.sql",
    "0010_alerting_state.sql",
    "0011_report_evidence.sql",
    "0012_wave9.sql",
    "0013_failure_reports.sql",
    "0023_ingest_receipt_events.sql",
    "0030_resolved_archive_retention.sql",
  ]) {
    sqlite.exec(migration(name));
  }
  sqlite.exec(`
    INSERT INTO tenant VALUES ('tenant-a', 'Tenant A', CURRENT_TIMESTAMP);
    INSERT INTO tenant VALUES ('tenant-b', 'Tenant B', CURRENT_TIMESTAMP);
    INSERT INTO ingest_triage (
      tenant_id, r2_key, kind, report_type_hint, detected_report_type,
      requested_report_type, attachment_index, attachment_filename,
      attachment_content_type, envelope_from, envelope_to, message_id,
      received_at, raw_size, sha256, error_code, error_detail, attempt_count,
      reprocess_status, first_seen_at, last_seen_at, resolved_at
    ) VALUES
      (
        'tenant-a', 'raw/unknown/2026-08-01/failure-malformed.eml',
        'malformed', 'dmarc-failure', NULL, NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'failure-parse-failed', 'Synthetic failure', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      ),
      (
        'tenant-a', 'raw/dmarc-failure/2026-08-01/failure-unmonitored.eml',
        'unmonitored', 'unknown', 'dmarc-failure', NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'unmonitored-domain', 'Synthetic failure', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      ),
      (
        'tenant-a', 'raw/unknown/2026-08-01/unrelated.eml',
        'malformed', 'unknown', 'unknown', NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        'unknown-format', 'Synthetic unknown', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      ),
      (
        'tenant-a', 'raw/unknown/2026-08-01/failure-unknown.eml',
        'unknown', 'dmarc-failure', 'unknown', NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        'unclassified-payload', 'Synthetic failure', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      ),
      (
        'tenant-a', 'raw/unknown/2026-08-01/failure-duplicate.eml',
        'duplicate', 'dmarc-failure', 'dmarc-failure', NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        'duplicate-report', 'Synthetic duplicate', 2, 'resolved',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z',
        '2026-08-01T00:00:00.000Z'
      ),
      (
        'tenant-b', 'raw/unknown/2026-08-01/other-tenant.eml',
        'malformed', 'dmarc-failure', NULL, NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        'failure-parse-failed', 'Synthetic failure', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      );
  `);

  const deleted = [];
  await expect(
    expireFailureReports({
      database: database(sqlite),
      archive: {
        delete(key) {
          deleted.push(key);
          return Promise.resolve();
        },
      },
      tenantId: "tenant-a",
      now: new Date("2026-08-08T00:00:00.000Z"),
      retentionDays: 7,
      limit: 10,
    }),
  ).resolves.toEqual({
    purgedReportIds: [],
    triageArchiveTargets: [
      {
        tenantId: "tenant-a",
        r2Key: "raw/dmarc-failure/2026-08-01/failure-unmonitored.eml",
      },
      {
        tenantId: "tenant-a",
        r2Key: "raw/unknown/2026-08-01/failure-duplicate.eml",
      },
      {
        tenantId: "tenant-a",
        r2Key: "raw/unknown/2026-08-01/failure-malformed.eml",
      },
      {
        tenantId: "tenant-a",
        r2Key: "raw/unknown/2026-08-01/failure-unknown.eml",
      },
    ],
    hasMore: false,
  });
  expect(deleted).toEqual([
    "raw/dmarc-failure/2026-08-01/failure-unmonitored.eml",
    "raw/unknown/2026-08-01/failure-duplicate.eml",
    "raw/unknown/2026-08-01/failure-malformed.eml",
    "raw/unknown/2026-08-01/failure-unknown.eml",
  ]);
  expect(
    sqlite
      .prepare("SELECT r2_key FROM ingest_triage WHERE tenant_id = 'tenant-a' ORDER BY r2_key")
      .all(),
  ).toEqual([{ r2_key: "raw/unknown/2026-08-01/unrelated.eml" }]);
  expect(
    sqlite
      .prepare("SELECT r2_key FROM ingest_triage WHERE tenant_id = 'tenant-b' ORDER BY r2_key")
      .all(),
  ).toEqual([{ r2_key: "raw/unknown/2026-08-01/other-tenant.eml" }]);
  expect(
    sqlite
      .prepare(
        `SELECT r2_key FROM failure_report_purge_tombstone
         WHERE tenant_id = 'tenant-a' ORDER BY r2_key`,
      )
      .all(),
  ).toEqual([
    { r2_key: "raw/dmarc-failure/2026-08-01/failure-unmonitored.eml" },
    { r2_key: "raw/unknown/2026-08-01/failure-duplicate.eml" },
    { r2_key: "raw/unknown/2026-08-01/failure-malformed.eml" },
    { r2_key: "raw/unknown/2026-08-01/failure-unknown.eml" },
  ]);
  expect(
    sqlite
      .prepare(
        `SELECT COUNT(*) AS count FROM failure_report_purge_tombstone
         WHERE tenant_id = 'tenant-b'`,
      )
      .get(),
  ).toEqual({ count: 0 });
  expect(() =>
    sqlite.exec(`
      INSERT INTO ingest_triage (
        tenant_id, r2_key, kind, report_type_hint, detected_report_type,
        requested_report_type, attachment_index, attachment_filename,
        attachment_content_type, envelope_from, envelope_to, message_id,
        received_at, raw_size, sha256, error_code, error_detail, attempt_count,
        reprocess_status, first_seen_at, last_seen_at, resolved_at
      ) VALUES (
        'tenant-a', 'raw/unknown/2026-08-01/failure-malformed.eml',
        'malformed', 'dmarc-failure', NULL, NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:01.000Z', 1,
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'late-write', 'Synthetic detail', 1, 'pending',
        '2026-08-01T00:00:01.000Z', '2026-08-01T00:00:01.000Z', NULL
      );
    `),
  ).toThrow("failure-sensitive raw object was purged");
});

it("expires dead-letter and processing-failure triage rows and updates ingest_receipt_event.raw_deleted_at", async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0001_initial.sql",
    "0002_ingest_triage.sql",
    "0003_report_discovery_method.sql",
    "0004_coordination.sql",
    "0005_dns_snapshots.sql",
    "0006_dns_authorization_cleanup.sql",
    "0008_alerting.sql",
    "0009_source_decisions.sql",
    "0010_alerting_state.sql",
    "0011_report_evidence.sql",
    "0012_wave9.sql",
    "0013_failure_reports.sql",
    "0023_ingest_receipt_events.sql",
    "0030_resolved_archive_retention.sql",
  ]) {
    sqlite.exec(migration(name));
  }
  sqlite.exec(`
    INSERT INTO tenant VALUES ('tenant-a', 'Tenant A', CURRENT_TIMESTAMP);
    INSERT INTO ingest_receipt_event (tenant_id, r2_key, reporter_domain, received_at) VALUES
      ('tenant-a', 'raw/dmarc-failure/2026-08-01/dead-letter.eml', 'sender.example.invalid', '2026-08-01T00:00:00.000Z'),
      ('tenant-a', 'raw/dmarc-failure/2026-08-01/proc-fail.eml', 'sender.example.invalid', '2026-08-01T00:00:00.000Z');
    INSERT INTO ingest_triage (
      tenant_id, r2_key, kind, report_type_hint, detected_report_type,
      requested_report_type, attachment_index, attachment_filename,
      attachment_content_type, envelope_from, envelope_to, message_id,
      received_at, raw_size, sha256, error_code, error_detail, attempt_count,
      reprocess_status, first_seen_at, last_seen_at, resolved_at
    ) VALUES
      (
        'tenant-a', 'raw/dmarc-failure/2026-08-01/dead-letter.eml',
        'dead-letter', 'dmarc-failure', 'dmarc-failure', NULL, -1, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        '1111111111111111111111111111111111111111111111111111111111111111',
        'failure-parse-failed', 'failure-parse-failed', 5, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      ),
      (
        'tenant-a', 'raw/dmarc-failure/2026-08-01/proc-fail.eml',
        'processing-failure', 'dmarc-failure', 'dmarc-failure', NULL, 0, NULL, NULL,
        'sender.example.invalid', 'recipient.example.invalid', NULL,
        '2026-08-01T00:00:00.000Z', 1,
        '2222222222222222222222222222222222222222222222222222222222222222',
        'broken-invariant', 'broken-invariant', 1, 'pending',
        '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL
      );
  `);

  const deleted = [];
  const result = await expireFailureReports({
    database: database(sqlite),
    archive: {
      delete(key) {
        deleted.push(key);
        return Promise.resolve();
      },
    },
    tenantId: "tenant-a",
    now: new Date("2026-08-08T00:00:00.000Z"),
    retentionDays: 7,
    limit: 10,
  });

  expect(result.triageArchiveTargets).toEqual([
    { tenantId: "tenant-a", r2Key: "raw/dmarc-failure/2026-08-01/dead-letter.eml" },
    { tenantId: "tenant-a", r2Key: "raw/dmarc-failure/2026-08-01/proc-fail.eml" },
  ]);
  expect(deleted).toEqual([
    "raw/dmarc-failure/2026-08-01/dead-letter.eml",
    "raw/dmarc-failure/2026-08-01/proc-fail.eml",
  ]);
  const receipts = sqlite
    .prepare(
      `SELECT r2_key, raw_deleted_at IS NOT NULL AS deleted
       FROM ingest_receipt_event WHERE tenant_id = 'tenant-a' ORDER BY r2_key`,
    )
    .all();
  expect(receipts).toEqual([
    { r2_key: "raw/dmarc-failure/2026-08-01/dead-letter.eml", deleted: 1 },
    { r2_key: "raw/dmarc-failure/2026-08-01/proc-fail.eml", deleted: 1 },
  ]);
});

function migration(name) {
  return readFileSync(new globalThis.URL(`../../migrations/${name}`, import.meta.url), {
    encoding: "utf8",
  });
}

function database(connection) {
  return {
    first(command) {
      return Promise.resolve(connection.prepare(command.sql).get(...command.params) ?? null);
    },
    all(command) {
      return Promise.resolve(connection.prepare(command.sql).all(...command.params));
    },
    batch(commands) {
      connection.exec("BEGIN IMMEDIATE");
      try {
        for (const command of commands) {
          connection.prepare(command.sql).run(...command.params);
        }
        connection.exec("COMMIT");
      } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
      }
      return Promise.resolve();
    },
  };
}
