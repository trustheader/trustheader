import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const migrationName = "0026_report_activity_provenance_invariant.sql";

describe("report activity provenance invariant migration 0026", () => {
  it("repairs the historical contradictory population without erasing identity", () => {
    const database = databaseBefore0026();
    try {
      insertActivityReport(database, 2601, null, "controlled-output");
      insertActivityReport(database, 2602, "", "controlled-output");
      insertActivityReport(database, 2603, "   ", "genuine-output");

      const before = database
        .prepare(
          `SELECT id, reporter_org, external_report_id, r2_key,
                  authenticity_effective_disposition
           FROM report
           WHERE id BETWEEN 2601 AND 2603
           ORDER BY id`,
        )
        .all();
      expect(before.map((row) => row.authenticity_effective_disposition)).toEqual([
        "include",
        "include",
        "include",
      ]);

      apply0026(database);

      const after = database
        .prepare(
          `SELECT id, reporter_org, external_report_id, r2_key,
                  authenticity_provenance_source,
                  authenticity_provenance_observed_at,
                  authenticity_source_event_id,
                  authenticity_excluded_by_default,
                  authenticity_effective_disposition
           FROM report
           WHERE id BETWEEN 2601 AND 2603
           ORDER BY id`,
        )
        .all();
      expect(after).toEqual(
        before.map((row) => ({
          id: row.id,
          reporter_org: row.reporter_org,
          external_report_id: row.external_report_id,
          r2_key: row.r2_key,
          authenticity_provenance_source: null,
          authenticity_provenance_observed_at: null,
          authenticity_source_event_id: null,
          authenticity_excluded_by_default: 1,
          authenticity_effective_disposition: "exclude",
        })),
      );
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("rejects blank activity identities on inserts and updates", () => {
    const database = databaseBefore0026();
    try {
      apply0026(database);
      for (const [offset, eventId] of [null, "", "   "].entries()) {
        expect(() =>
          insertActivityReport(database, 2610 + offset, eventId, "receiver-output"),
        ).toThrow("partial report authenticity shape");
      }

      insertActivityReport(database, 2620, "event-2620", "receiver-output");
      expect(() =>
        database.exec(`
          UPDATE report
          SET authenticity_source_event_id = '  '
          WHERE id = 2620;
        `),
      ).toThrow("partial report authenticity shape");
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("continues to accept complete activity and operator-upload shapes", () => {
    const database = databaseBefore0026();
    try {
      apply0026(database);
      expect(() =>
        insertActivityReport(database, 2630, "event-2630", "receiver-output"),
      ).not.toThrow();
      expect(() => insertOperatorUpload(database, 2631)).not.toThrow();
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseBefore0026() {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name < migrationName)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  return database;
}

function apply0026(database) {
  database.exec(readFileSync(join(migrationsDirectory, migrationName), "utf8"));
}

function insertActivityReport(database, id, eventId, reporterOrg) {
  insertReportSql(
    database,
    id,
    reporterOrg,
    `'email-routing-activity', '2026-08-23T00:00:00.000Z', ${sqlValue(eventId)}, 50, 1, 0, 'include'`,
  );
}

function insertOperatorUpload(database, id) {
  insertReportSql(
    database,
    id,
    "operator-upload",
    `'operator-upload', '2026-08-23T00:00:00.000Z', NULL, 50, 0, 1, 'exclude'`,
  );
}

function insertReportSql(database, id, reporterOrg, authenticityValues) {
  database.exec(`
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count,
      authenticity_provenance_source, authenticity_provenance_observed_at,
      authenticity_source_event_id, authenticity_confidence_score,
      authenticity_flagged, authenticity_excluded_by_default,
      authenticity_effective_disposition
    ) VALUES (
      ${String(id)}, 'default', 'dmarc-aggregate', ${sqlValue(reporterOrg)},
      'reports@receiver.example.invalid', 'report-${String(id)}',
      'example.invalid', 1, 2,
      'raw/dmarc-aggregate/2026-08-23/report-${String(id)}.xml', 'rfc9990',
      '2026-08-23T00:00:00.000Z', 1, ${authenticityValues}
    );
  `);
}

function sqlValue(value) {
  return value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}
