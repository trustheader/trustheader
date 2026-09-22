import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("no-report alert migration 0024", () => {
  it("backfills one disabled domain rule and freshness epoch per monitored domain", () => {
    const database = databaseThrough("0023_ingest_receipt_events.sql");
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('second', 'Second', '2026-08-23T00:00:00Z');

        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'same.invalid', '2026-08-20T00:00:00Z', 'central', '${"a".repeat(48)}', 1),
          ('second', 'same.invalid', '2026-08-21T00:00:00Z', 'central', '${"b".repeat(48)}', 1),
          ('default', 'inactive.invalid', '2026-08-22T00:00:00Z', 'central', '${"c".repeat(48)}', 0);
      `);

      database.exec(readMigration("0024_no_report_alerts.sql"));

      expect(
        database
          .prepare(
            `SELECT tenant_id, domain, report_expectation_started_at
             FROM monitored_domain
             WHERE domain IN ('same.invalid', 'inactive.invalid')
             ORDER BY tenant_id, domain`,
          )
          .all(),
      ).toEqual([
        {
          tenant_id: "default",
          domain: "inactive.invalid",
          report_expectation_started_at: "2026-08-22T00:00:00Z",
        },
        {
          tenant_id: "default",
          domain: "same.invalid",
          report_expectation_started_at: "2026-08-20T00:00:00Z",
        },
        {
          tenant_id: "second",
          domain: "same.invalid",
          report_expectation_started_at: "2026-08-21T00:00:00Z",
        },
      ]);

      const rules = database
        .prepare(
          `SELECT tenant_id, subject_domain, config_json, is_enabled
           FROM alert_rule
           WHERE rule_type = 'no-report'
           ORDER BY tenant_id, subject_domain`,
        )
        .all();
      expect(rules).toHaveLength(3);
      expect(
        rules.map(({ tenant_id, subject_domain, is_enabled }) => ({
          tenant_id,
          subject_domain,
          is_enabled,
        })),
      ).toEqual([
        { tenant_id: "default", subject_domain: "inactive.invalid", is_enabled: 0 },
        { tenant_id: "default", subject_domain: "same.invalid", is_enabled: 0 },
        { tenant_id: "second", subject_domain: "same.invalid", is_enabled: 0 },
      ]);
      for (const rule of rules) {
        const config = JSON.parse(rule.config_json);
        expect(config).toEqual({
          configVersion: 1,
          delivery: "digest",
          scope: [rule.subject_domain],
          channelIds: [],
          threshold: 1,
          evaluationIntervalSeconds: 3600,
          dedupeWindowSeconds: 86400,
          baselineWindowDays: null,
          comparisonWindowDays: null,
          suppressions: [],
          parameters: {
            severity: "warn",
            expectedReportIntervalSeconds: 86400,
          },
        });
      }
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM alert_rule
             WHERE rule_type != 'no-report' AND subject_domain IS NOT NULL`,
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(() =>
        database.exec(`
          INSERT INTO alert_rule (
            tenant_id, rule_type, subject_domain, config_json, is_enabled,
            created_at, updated_at
          )
          SELECT tenant_id, rule_type, subject_domain, config_json, is_enabled,
                 created_at, updated_at
          FROM alert_rule
          WHERE tenant_id = 'default'
            AND rule_type = 'no-report'
            AND subject_domain = 'same.invalid';
        `),
      ).toThrow();
      database.exec(
        `DELETE FROM monitored_domain
         WHERE tenant_id = 'default' AND domain = 'same.invalid'`,
      );
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_rule
             WHERE tenant_id = 'default' AND rule_type = 'no-report'
               AND subject_domain = 'same.invalid'`,
          )
          .get(),
      ).toEqual({ count: 1 });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readMigration(migration));
  }
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}
