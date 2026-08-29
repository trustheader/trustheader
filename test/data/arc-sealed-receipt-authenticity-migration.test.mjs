import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const migrationName = "0060_arc_sealed_receipt_authenticity.sql";

describe("ARC-sealed receipt authenticity migration 0060", () => {
  it("aborts rather than relabelling historical activity evidence as ARC proof", () => {
    const database = databaseBefore0060();
    try {
      insertReport(database, 6001, "email-routing-activity", "legacy-event-6001");

      expect(() => apply0060(database)).toThrow("CHECK constraint failed");

      expect(
        database
          .prepare(
            `SELECT authenticity_provenance_source, authenticity_source_event_id,
                    authenticity_excluded_by_default, authenticity_effective_disposition
             FROM report WHERE id = 6001`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: "email-routing-activity",
        authenticity_source_event_id: "legacy-event-6001",
        authenticity_excluded_by_default: 0,
        authenticity_effective_disposition: "include",
      });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("accepts complete ARC receipt provenance and rejects old, blank and partial shapes", () => {
    const database = databaseBefore0060();
    try {
      apply0060(database);
      expect(() =>
        insertReport(database, 6010, "arc-sealed-receipt", "arc-sha256:valid"),
      ).not.toThrow();
      expect(() => insertReport(database, 6011, "email-routing-activity", "old-event")).toThrow(
        "partial report authenticity shape",
      );
      expect(() => insertReport(database, 6012, "arc-sealed-receipt", "   ")).toThrow(
        "partial report authenticity shape",
      );
      expect(() =>
        database.exec(`
          UPDATE report
          SET authenticity_source_event_id = NULL
          WHERE id = 6010;
        `),
      ).toThrow("partial report authenticity shape");
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("preserves only existing null and operator-upload provenance", () => {
    const database = databaseBefore0060();
    try {
      insertReport(database, 6020, "operator-upload", null);
      insertReport(database, 6021, null, null, null);

      apply0060(database);

      expect(
        database
          .prepare(
            `SELECT id, authenticity_provenance_source,
                    authenticity_provenance_observed_at, authenticity_source_event_id
             FROM report WHERE id IN (6020, 6021) ORDER BY id`,
          )
          .all(),
      ).toEqual([
        {
          id: 6020,
          authenticity_provenance_source: "operator-upload",
          authenticity_provenance_observed_at: "2026-08-29T00:00:00.000Z",
          authenticity_source_event_id: null,
        },
        {
          id: 6021,
          authenticity_provenance_source: null,
          authenticity_provenance_observed_at: null,
          authenticity_source_event_id: null,
        },
      ]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function databaseBefore0060() {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name < migrationName)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  return database;
}

function apply0060(database) {
  database.exec(readFileSync(join(migrationsDirectory, migrationName), "utf8"));
}

function insertReport(
  database,
  id,
  provenanceSource,
  eventId,
  observedAt = "2026-08-29T00:00:00.000Z",
) {
  database
    .prepare(
      `INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, period_start, period_end, r2_key,
        schema_generation, received_at, record_count,
        authenticity_provenance_source, authenticity_provenance_observed_at,
        authenticity_source_event_id, authenticity_confidence_score,
        authenticity_flagged, authenticity_excluded_by_default,
        authenticity_effective_disposition
      ) VALUES (
        ?, 'default', 'dmarc-aggregate', 'Synthetic Reporter',
        'reports@receiver.example.invalid', ?, 'example.invalid', 1, 2, ?,
        'rfc9990', '2026-08-29T00:00:00.000Z', 1, ?, ?, ?, 80, 0, 0, 'include'
      )`,
    )
    .run(
      id,
      `report-${String(id)}`,
      `raw/dmarc-aggregate/2026-08-29/report-${String(id)}.eml`,
      provenanceSource,
      observedAt,
      eventId,
    );
}
