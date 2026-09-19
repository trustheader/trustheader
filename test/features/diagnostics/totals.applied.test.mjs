import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..", "..");
const window = {
  tenantId: "tenant-a",
  previousFrom: "2026-06-21T00:00:00.000Z",
  from: "2026-07-21T00:00:00.000Z",
  to: "2026-08-20T00:00:00.000Z",
};

describe("diagnostics totals against the applied schema", () => {
  it("matches the verbatim C1 totals query for every column across Wave 69 interleavings and duplicate bounds", () => {
    const cases = [
      {
        name: "earliest duplicate before previous_from with a later duplicate in the window",
        rows: [
          ["before-previous", "2026-06-20T23:59:59.999Z", 0],
          ["before-previous", "2026-07-22T00:00:00.000Z", 1],
        ],
      },
      {
        name: "duplicates straddling from",
        rows: [
          ["straddles-from", "2026-07-20T23:59:59.999Z", 0],
          ["straddles-from", "2026-07-21T00:00:00.000Z", 1],
        ],
      },
      {
        name: "duplicates on each boundary instant",
        rows: [
          ["previous-start", "2026-06-21T00:00:00.000Z", 0],
          ["from-start", "2026-07-21T00:00:00.000Z", 1],
          ["to-start", "2026-08-20T00:00:00.000Z", 2],
        ],
      },
      {
        name: "equal earliest duplicate timestamps across attachment rows",
        rows: [
          ["equal-earliest", "2026-07-22T00:00:00.000Z", 0],
          ["equal-earliest", "2026-07-22T00:00:00.000Z", 1],
        ],
      },
    ];

    for (const fixture of cases) {
      const database = new DatabaseSync(":memory:");
      try {
        applyMigrations(database);
        database.exec(`
          INSERT INTO tenant (tenant_id, name, created_at) VALUES
            ('tenant-a', 'A', '2026-01-01T00:00:00.000Z'),
            ('tenant-b', 'B', '2026-01-01T00:00:00.000Z');
        `);
        for (const [key, timestamp, attachmentIndex] of fixture.rows) {
          triage(database, key, timestamp, attachmentIndex);
        }
        seedWave69Interleaving(database);
        triage(database, "other-tenant", "2026-07-22T00:00:00.000Z", 0, "tenant-b");

        expect(loadCurrentTotals(database), fixture.name).toEqual(loadC1Totals(database));
      } finally {
        database.close();
      }
    }
  });

  it("counts a duplicate r2 key only on the UTC day of its earliest duplicate triage row", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00.000Z');
      `);
      triage(database, "same-payload", "2026-07-20T12:00:00.000Z", 0);
      triage(database, "same-payload", "2026-08-01T12:00:00.000Z", 1);

      expect(loadTotals(database)).toMatchObject({
        current_deduplicated_payloads: 0,
        previous_deduplicated_payloads: 1,
      });
    } finally {
      database.close();
    }
  });

  it("sums at most the two adjacent 30-day daily-counter windows", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00.000Z');
        INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads)
          VALUES ('tenant-a', '2026-06-21', 2), ('tenant-a', '2026-07-21', 3);
      `);

      const rows = database
        .prepare(projectionTotalsSql())
        .all(
          window.tenantId,
          window.previousFrom.slice(0, 10),
          window.from.slice(0, 10),
          window.to.slice(0, 10),
        );
      expect(rows).toEqual([
        expect.objectContaining({ window: "current", tenant_attributed_received_payloads: 3 }),
        expect.objectContaining({ window: "previous", tenant_attributed_received_payloads: 2 }),
      ]);
    } finally {
      database.close();
    }
  });
});

function applyMigrations(database) {
  for (const migration of readdirSync(join(root, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(root, "migrations", migration), "utf8"));
  }
}

function loadTotals(database) {
  return loadCurrentTotals(database);
}

function loadCurrentTotals(database) {
  return database
    .prepare(currentTotalsSql())
    .get(window.tenantId, window.previousFrom, window.from, window.to);
}

function loadC1Totals(database) {
  return database
    .prepare(C1_TOTALS_SQL)
    .get(window.tenantId, window.previousFrom, window.from, window.to);
}

function currentTotalsSql() {
  return sqlConstant("totalsSql");
}

function projectionTotalsSql() {
  return sqlConstant("projectionTotalsSql");
}

function sqlConstant(name) {
  const source = readFileSync(
    join(root, "src", "features", "diagnostics", "repository.ts"),
    "utf8",
  );
  const match = source.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`, "u"));
  if (match?.[1] === undefined) throw new Error(`diagnostics ${name} SQL was not found`);
  return match[1];
}

function triage(database, key, timestamp, attachmentIndex, tenantId = window.tenantId) {
  database
    .prepare(
      `INSERT INTO ingest_triage
        (tenant_id, r2_key, kind, report_type_hint, attachment_index, envelope_from, envelope_to,
         received_at, raw_size, sha256, error_code, error_detail, attempt_count, reprocess_status,
         first_seen_at, last_seen_at, resolved_at)
       VALUES (?, ?, 'duplicate', 'unknown', ?, 'sender@example.invalid', 'reports@example.invalid',
         ?, 1, ?, 'test', 'test', 1, 'resolved', ?, ?, NULL)`,
    )
    .run(
      tenantId,
      `raw/unknown/${key}.xml`,
      attachmentIndex,
      timestamp,
      `${key}${String(attachmentIndex)}`.padEnd(64, "a").slice(0, 64),
      timestamp,
      timestamp,
    );
}

function seedWave69Interleaving(database) {
  // Reports can precede their receipts; classifications then arrive around both windows.
  database.exec(`
    INSERT INTO report
      (tenant_id, report_type, reporter_org, reporter_email, external_report_id, policy_domain,
       period_start, period_end, r2_key, schema_generation, received_at, record_count)
    VALUES
      ('tenant-a', 'dmarc-aggregate', NULL, 'receiver@example.invalid', 'previous-report',
       'example.invalid', 1, 2, 'previous-receipt', 'rfc9990', '2026-06-22T00:00:00.000Z', 1),
      ('tenant-a', 'dmarc-aggregate', NULL, 'receiver@example.invalid', 'current-report',
       'example.invalid', 3, 4, 'current-receipt', 'rfc9990', '2026-07-22T00:00:00.000Z', 1);
    INSERT INTO ingest_receipt_event
      (tenant_id, r2_key, reporter_domain, received_at, dead_lettered_at,
       external_dependency_failed_at, external_dependency)
    VALUES
      ('tenant-a', 'previous-receipt', 'receiver.invalid', '2026-06-22T00:00:00.000Z',
       '2026-06-22T01:00:00.000Z', '2026-06-22T02:00:00.000Z', 'r2'),
      ('tenant-a', 'current-receipt', 'receiver.invalid', '2026-07-22T00:00:00.000Z',
       '2026-07-22T01:00:00.000Z', '2026-07-22T02:00:00.000Z', 'r2');
    INSERT INTO ingest_triage
      (tenant_id, r2_key, kind, report_type_hint, attachment_index, envelope_from, envelope_to,
       received_at, raw_size, sha256, error_code, error_detail, attempt_count, reprocess_status,
       first_seen_at, last_seen_at, resolved_at)
    VALUES
      ('tenant-a', 'previous-receipt', 'unknown', 'unknown', 0, 'sender@example.invalid',
       'reports@example.invalid', '2026-06-22T00:00:00.000Z', 1,
       'p',
       'test', 'test', 1, 'pending', '2026-06-22T00:00:00.000Z', '2026-06-22T00:00:00.000Z', NULL),
      ('tenant-a', 'current-receipt', 'unknown', 'unknown', 0, 'sender@example.invalid',
       'reports@example.invalid', '2026-07-22T00:00:00.000Z', 1,
       'c',
       'test', 'test', 1, 'pending', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z', NULL),
      ('tenant-a', 'previous-resolved', 'malformed', 'unknown', 0, 'sender@example.invalid',
       'reports@example.invalid', '2026-06-23T00:00:00.000Z', 1,
       'd',
       'test', 'test', 1, 'resolved', '2026-06-23T00:00:00.000Z', '2026-06-23T00:00:00.000Z', '2026-06-23T00:00:00.000Z'),
      ('tenant-a', 'current-resolved', 'malformed', 'unknown', 0, 'sender@example.invalid',
       'reports@example.invalid', '2026-07-23T00:00:00.000Z', 1,
       'e',
       'test', 'test', 1, 'resolved', '2026-07-23T00:00:00.000Z', '2026-07-23T00:00:00.000Z', '2026-07-23T00:00:00.000Z');
  `);
}

// C1 is the frozen authoritative source for this optimisation. Keep this text verbatim.
const C1_TOTALS_SQL = `
  WITH window (tenant_id, previous_from_at, from_at, to_at) AS (VALUES (?, ?, ?, ?)),
  duplicates AS (
    SELECT r2_key, MIN(first_seen_at) AS first_seen_at
    FROM ingest_triage
    WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'duplicate'
    GROUP BY r2_key
  ),
  receipt_totals AS (
    SELECT
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) THEN 1 END) AS current_received,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) THEN 1 END) AS previous_received,
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) AND dead_lettered_at IS NOT NULL THEN 1 END) AS current_dead_lettered,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) AND dead_lettered_at IS NOT NULL THEN 1 END) AS previous_dead_lettered,
      COUNT(CASE WHEN received_at >= (SELECT from_at FROM window) AND external_dependency_failed_at IS NOT NULL THEN 1 END) AS current_external_failure,
      COUNT(CASE WHEN received_at < (SELECT from_at FROM window) AND external_dependency_failed_at IS NOT NULL THEN 1 END) AS previous_external_failure
    FROM ingest_receipt_event
    WHERE tenant_id = (SELECT tenant_id FROM window)
      AND received_at >= (SELECT previous_from_at FROM window)
      AND received_at < (SELECT to_at FROM window)
  ),
  accepted_report_children AS (
    SELECT report.r2_key, receipt.received_at, COUNT(*) AS child_count
    FROM report
    INNER JOIN ingest_receipt_event AS receipt
      ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
    WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
      AND receipt.received_at >= (SELECT previous_from_at FROM window)
      AND receipt.received_at < (SELECT to_at FROM window)
    GROUP BY report.r2_key, receipt.received_at
  ),
  triage_totals AS (
    SELECT
      COUNT(CASE WHEN resolved_at IS NOT NULL AND resolved_at >= (SELECT from_at FROM window)
        AND resolved_at < (SELECT to_at FROM window) THEN 1 END) AS current_resolved,
      COUNT(CASE WHEN resolved_at IS NOT NULL AND resolved_at >= (SELECT previous_from_at FROM window)
        AND resolved_at < (SELECT from_at FROM window) THEN 1 END) AS previous_resolved
    FROM ingest_triage
    WHERE tenant_id = (SELECT tenant_id FROM window)
  )
  SELECT
    (SELECT current_received FROM receipt_totals) AS current_tenant_attributed_received_payloads,
    (SELECT previous_received FROM receipt_totals) AS previous_tenant_attributed_received_payloads,
    (SELECT COUNT(*) FROM accepted_report_children WHERE received_at >= (SELECT from_at FROM window)) AS current_payloads_with_accepted_report_children,
    (SELECT COUNT(*) FROM accepted_report_children WHERE received_at < (SELECT from_at FROM window)) AS previous_payloads_with_accepted_report_children,
    (SELECT COALESCE(SUM(child_count), 0) FROM accepted_report_children WHERE received_at >= (SELECT from_at FROM window)) AS current_accepted_report_children,
    (SELECT COALESCE(SUM(child_count), 0) FROM accepted_report_children WHERE received_at < (SELECT from_at FROM window)) AS previous_accepted_report_children,
    (SELECT current_resolved FROM triage_totals) AS current_resolved_classification_records,
    (SELECT previous_resolved FROM triage_totals) AS previous_resolved_classification_records,
    (SELECT COUNT(DISTINCT receipt.r2_key) FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window) AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window) AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved')) AS current_active_unresolved,
    (SELECT COUNT(DISTINCT receipt.r2_key) FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window) AND receipt.received_at >= (SELECT previous_from_at FROM window)
        AND receipt.received_at < (SELECT from_at FROM window) AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved')) AS previous_active_unresolved,
    (SELECT COUNT(*) FROM duplicates WHERE first_seen_at >= (SELECT from_at FROM window)
      AND first_seen_at < (SELECT to_at FROM window)) AS current_deduplicated_payloads,
    (SELECT COUNT(*) FROM duplicates WHERE first_seen_at >= (SELECT previous_from_at FROM window)
      AND first_seen_at < (SELECT from_at FROM window)) AS previous_deduplicated_payloads,
    (SELECT current_dead_lettered FROM receipt_totals) AS current_dead_lettered_payloads,
    (SELECT previous_dead_lettered FROM receipt_totals) AS previous_dead_lettered_payloads,
    (SELECT current_external_failure FROM receipt_totals) AS current_external_dependency_failure_payloads,
    (SELECT previous_external_failure FROM receipt_totals) AS previous_external_dependency_failure_payloads
`;
