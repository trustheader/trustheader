import type { SQLInputValue } from "node:sqlite";

import { expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1ReportsFeatureRepository } from "../../../src/features/reports/repository";
import { migratedDatabase } from "../../support/migrated-database";

const MIXED = "raw/unknown/2026-08-18/mixed.eml";
const TRIAGED = "raw/unknown/2026-08-18/triaged.eml";
const PLAIN = "raw/unknown/2026-08-18/plain.eml";

it("marks every report of a message that holds a failure report, stored or in triage", async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite.exec(`
      INSERT OR IGNORE INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-a', 'A', '2026-08-18T00:00:00.000Z'), ('tenant-b', 'B', '2026-08-18T00:00:00.000Z');
    `);
    const report = sqlite.prepare(`
      INSERT INTO report (
        id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
        period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (?, ?, ?, 'reports@receiver.example.invalid', ?, 'example.invalid',
        1, 2, ?, 'rfc9990', '2026-08-18T00:00:00.000Z', 1)
    `);
    report.run(1, "tenant-a", "dmarc-aggregate", "one", MIXED);
    report.run(2, "tenant-a", "tlsrpt", "two", MIXED);
    report.run(3, "tenant-a", "dmarc-failure", "three", MIXED);
    report.run(4, "tenant-a", "dmarc-aggregate", "four", TRIAGED);
    report.run(5, "tenant-a", "dmarc-aggregate", "five", PLAIN);
    // Another tenant's failure report under the same key does not affect tenant-a.
    report.run(6, "tenant-b", "dmarc-failure", "six", PLAIN);
    const triage = sqlite.prepare(`
      INSERT INTO ingest_triage (
        tenant_id, r2_key, kind, report_type_hint, detected_report_type, attachment_index,
        envelope_from, envelope_to, received_at, raw_size, sha256, error_code, error_detail,
        attempt_count, reprocess_status, first_seen_at, last_seen_at
      ) VALUES ('tenant-a', ?, ?, 'unknown', ?, 0, 'a@example.invalid', 'b@example.invalid',
        '2026-08-18T00:00:00.000Z', 1, 'synthetic', 'code', 'detail', 1, 'resolved',
        '2026-08-18T00:00:00.000Z', '2026-08-18T00:00:00.000Z')
    `);
    triage.run(TRIAGED, "duplicate", "dmarc-failure");
    triage.run(PLAIN, "unknown", null);

    const repository = createD1ReportsFeatureRepository(tenantDatabase(sqlite));
    const marked: Record<number, boolean | undefined> = {};
    for (const id of [1, 2, 3, 4, 5]) {
      marked[id] = (
        await repository.findReportArchiveReference("tenant-a", id)
      )?.holdsFailureReport;
    }
    expect(marked).toEqual({ 1: true, 2: true, 3: true, 4: true, 5: false });
  } finally {
    sqlite.close();
  }
});

function tenantDatabase(sqlite: ReturnType<typeof migratedDatabase>): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: SQLInputValue[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values as SQLInputValue[];
          return statement;
        },
        first: () => Promise.resolve(sqlite.prepare(sql).get(...bindings) ?? null),
        all: () => Promise.resolve({ results: sqlite.prepare(sql).all(...bindings) }),
        run: () => Promise.resolve(sqlite.prepare(sql).run(...bindings)),
      };
      return statement;
    },
  };
}
