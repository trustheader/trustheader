import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { maintainResolvedNonReportArchives } from "../../src/storage/resolved-archive-retention.ts";
import { recordResolvedDuplicateTriage } from "../../src/storage/triage.ts";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("resolved duplicate triage against the applied schema", () => {
  it("keeps two receipt and arrival identities at one canonical report and one retry-safe outcome", async () => {
    const sqlite = databaseThrough("0066_remove_environment_isolation_proof.sql");
    try {
      const tenantId = "tenant-duplicate-synthetic";
      const firstKey = "raw/dmarc-aggregate/2026-07-01/first.xml";
      const duplicateKey = "raw/dmarc-aggregate/2026-07-01/duplicate.xml";
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('${tenantId}', 'Duplicate test tenant', '2026-07-01T00:00:00.000Z');
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active,
           report_expectation_started_at)
        VALUES
          ('${tenantId}', 'example.invalid', '2026-07-01T00:00:00.000Z',
           'central', '${"a".repeat(48)}', 1, '2026-07-01T00:00:00.000Z');
        INSERT INTO report (
          id, tenant_id, report_type, reporter_org, reporter_email,
          external_report_id, policy_domain, period_start, period_end, r2_key,
          schema_generation, received_at, record_count
        ) VALUES (
          9001, '${tenantId}', 'dmarc-aggregate', 'Synthetic Reporter',
          'reports@reporter.example.invalid', 'aggregate-identity', 'example.invalid',
          1782864000, 1782950400, '${firstKey}', 'rfc9990',
          '2026-07-01T00:00:00.000Z', 1
        );
        INSERT INTO ingest_receipt_event
          (tenant_id, r2_key, reporter_domain, received_at, ingest_origin)
        VALUES
          ('${tenantId}', '${firstKey}', 'reporter.example.invalid',
           '2026-07-01T00:00:00.000Z', 'smtp'),
          ('${tenantId}', '${duplicateKey}', 'reporter.example.invalid',
           '2026-07-01T00:01:00.000Z', 'smtp');
        INSERT INTO dmarc_aggregate_arrival
          (tenant_id, r2_key, policy_domain, received_at, parsed_at)
        VALUES
          ('${tenantId}', '${firstKey}', 'example.invalid',
           '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:01.000Z'),
          ('${tenantId}', '${duplicateKey}', 'example.invalid',
           '2026-07-01T00:01:00.000Z', '2026-07-01T00:01:01.000Z');
      `);

      const input = {
        message: ingestMessage(tenantId, duplicateKey, "dmarc-aggregate"),
        policyDomain: "example.invalid",
        detectedReportType: "dmarc-aggregate",
        attachmentIndex: 0,
        attempts: 1,
        observedAt: "2026-07-01T00:02:00.000Z",
      };
      const triage = triageDatabase(sqlite);
      await recordResolvedDuplicateTriage(triage, input);
      await recordResolvedDuplicateTriage(triage, {
        ...input,
        attempts: 2,
        observedAt: "2026-07-01T00:03:00.000Z",
      });

      expect(
        sqlite
          .prepare(
            `SELECT
               (SELECT COUNT(*) FROM ingest_receipt_event WHERE tenant_id = ?) AS receipts,
               (SELECT COUNT(*) FROM dmarc_aggregate_arrival WHERE tenant_id = ?) AS arrivals,
               (SELECT COUNT(*) FROM report WHERE tenant_id = ?) AS reports,
               (SELECT COUNT(*) FROM ingest_triage WHERE tenant_id = ?) AS triage_rows`,
          )
          .get(tenantId, tenantId, tenantId, tenantId),
      ).toEqual({ receipts: 2, arrivals: 2, reports: 1, triage_rows: 1 });
      expect(
        sqlite
          .prepare(
            `SELECT kind, error_code, reprocess_status, attempt_count, attachment_filename,
                    attachment_content_type
             FROM ingest_triage WHERE tenant_id = ? AND r2_key = ?`,
          )
          .get(tenantId, duplicateKey),
      ).toEqual({
        kind: "duplicate",
        error_code: "duplicate-report",
        reprocess_status: "resolved",
        attempt_count: 2,
        attachment_filename: null,
        attachment_content_type: null,
      });

      const removed = [];
      const retention = {
        database: retentionDatabase(sqlite),
        archive: { delete: async (key) => removed.push(key) },
        now: new Date("2026-08-02T00:00:00.000Z"),
      };
      await expect(maintainResolvedNonReportArchives(retention)).resolves.toMatchObject({
        rawDeleted: 1,
        lifecycleDeleted: 0,
      });
      await expect(maintainResolvedNonReportArchives(retention)).resolves.toMatchObject({
        rawDeleted: 0,
        lifecycleDeleted: 0,
      });
      expect(removed).toEqual([duplicateKey]);
      expect(
        sqlite
          .prepare(
            `SELECT raw_deleted_at FROM ingest_receipt_event
             WHERE tenant_id = ? AND r2_key = ?`,
          )
          .get(tenantId, duplicateKey).raw_deleted_at,
      ).toBe("2026-08-02T00:00:00.000Z");

      await expect(
        maintainResolvedNonReportArchives({
          ...retention,
          now: new Date("2026-10-01T00:00:00.000Z"),
        }),
      ).resolves.toMatchObject({ rawDeleted: 0, lifecycleDeleted: 1 });
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM ingest_triage WHERE tenant_id = ?")
          .get(tenantId),
      ).toEqual({ count: 0 });
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
          .get(tenantId),
      ).toEqual({ count: 1 });
    } finally {
      sqlite.close();
    }
  });
});

function ingestMessage(tenantId, r2Key, reportTypeHint) {
  return {
    tenantId,
    r2Key,
    reportTypeHint,
    envelopeFrom: "reports@reporter.example.invalid",
    envelopeTo: "aggregate@example.invalid",
    messageId: null,
    receivedAt: "2026-07-01T00:01:00.000Z",
    rawSize: 100,
    sha256: "a".repeat(64),
    ingestOrigin: "smtp",
  };
}

function triageDatabase(sqlite) {
  return {
    async run(command) {
      const result = sqlite.prepare(command.sql).run(...command.params);
      return { changes: result.changes };
    },
    async all(command) {
      return sqlite.prepare(command.sql).all(...command.params);
    },
    async first(command) {
      return sqlite.prepare(command.sql).get(...command.params) ?? null;
    },
  };
}

function retentionDatabase(sqlite) {
  return {
    async all(command) {
      return sqlite.prepare(command.sql).all(...command.params);
    },
    async run(command) {
      const result = sqlite.prepare(command.sql).run(...command.params);
      return { changes: result.changes };
    },
    async batch(commands) {
      sqlite.exec("BEGIN");
      try {
        for (const command of commands) sqlite.prepare(command.sql).run(...command.params);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
