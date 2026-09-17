import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const repositoryRoot = join(import.meta.dirname, "..", "..", "..");
const window = {
  tenantId: "tenant-a",
  previousFrom: "2026-06-20T12:00:00.000Z",
  from: "2026-07-20T12:00:00.000Z",
  to: "2026-08-19T12:00:00.000Z",
};

describe("diagnostics totals against the applied schema", () => {
  it("keeps the consolidated query equivalent to the receipt-scan baseline across lifecycle and window cases", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      seed(database);

      const baseline = loadLegacyTotals(database, window.tenantId);
      const totals = loadTotals(database, window.tenantId);

      expect(baseline).toEqual({
        tenant_attributed_received_payloads: 6,
        payloads_with_accepted_report_children: 1,
        accepted_report_children: 2,
        resolved_classification_records: 1,
        active_unresolved_current: 1,
        active_unresolved_previous: 1,
        deduplicated_payloads: 1,
        dead_lettered_payloads: 2,
        external_dependency_failure_payloads: 2,
      });
      expect(totals).toEqual(baseline);
    } finally {
      database.close();
    }
  });

  it("returns integer zeroes rather than NULL for an empty tenant window", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      database.exec(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-empty', 'Empty', '2026-01-01T00:00:00.000Z')",
      );

      const baseline = loadLegacyTotals(database, "tenant-empty");
      const totals = loadTotals(database, "tenant-empty");

      expect(baseline).toEqual({
        tenant_attributed_received_payloads: 0,
        payloads_with_accepted_report_children: 0,
        accepted_report_children: 0,
        resolved_classification_records: 0,
        active_unresolved_current: 0,
        active_unresolved_previous: 0,
        deduplicated_payloads: 0,
        dead_lettered_payloads: 0,
        external_dependency_failure_payloads: 0,
      });
      expect(totals).toEqual(baseline);
    } finally {
      database.close();
    }
  });
});

function applyMigrations(database) {
  for (const migration of readdirSync(join(repositoryRoot, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort())
    database.exec(readFileSync(join(repositoryRoot, "migrations", migration), "utf8"));
}

function loadTotals(database, tenantId) {
  return database.prepare(totalsSql()).get(tenantId, window.from, window.to, window.previousFrom);
}

function loadLegacyTotals(database, tenantId) {
  return database
    .prepare(legacyTotalsSql)
    .get(tenantId, window.from, window.to, window.previousFrom);
}

function totalsSql() {
  const source = readFileSync(
    join(repositoryRoot, "src", "features", "diagnostics", "repository.ts"),
    "utf8",
  );
  const match = source.match(/const totalsSql = `([\s\S]*?)`;/u);
  if (match?.[1] === undefined) throw new Error("diagnostics totals SQL was not found");
  return match[1];
}

// This is the pre-MSS-0404 production query. The fixture pins equivalent results while the
// production statement removes its repeated receipt-window scans.
const legacyTotalsSql = `
  WITH window (tenant_id, from_at, to_at, previous_from_at) AS (VALUES (?, ?, ?, ?)),
  receipt_totals AS (
    SELECT COUNT(*) AS received_payloads,
      COUNT(CASE WHEN dead_lettered_at IS NOT NULL THEN 1 END) AS dead_lettered_payloads,
      COUNT(CASE WHEN external_dependency_failed_at IS NOT NULL THEN 1 END) AS external_dependency_failure_payloads
    FROM ingest_receipt_event
    WHERE tenant_id = (SELECT tenant_id FROM window)
      AND received_at >= (SELECT from_at FROM window)
      AND received_at < (SELECT to_at FROM window)
  )
  SELECT
    (SELECT received_payloads FROM receipt_totals) AS tenant_attributed_received_payloads,
    (SELECT COUNT(DISTINCT report.r2_key) FROM report
      INNER JOIN ingest_receipt_event AS receipt
        ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)) AS payloads_with_accepted_report_children,
    (SELECT COUNT(*) FROM report
      INNER JOIN ingest_receipt_event AS receipt
        ON receipt.tenant_id = report.tenant_id AND receipt.r2_key = report.r2_key
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)) AS accepted_report_children,
    (SELECT COUNT(*) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND resolved_at IS NOT NULL
        AND resolved_at >= (SELECT from_at FROM window)
        AND resolved_at < (SELECT to_at FROM window)) AS resolved_classification_records,
    (SELECT COUNT(DISTINCT receipt.r2_key)
      FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT from_at FROM window)
        AND receipt.received_at < (SELECT to_at FROM window)
        AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved'))
      AS active_unresolved_current,
    (SELECT COUNT(DISTINCT receipt.r2_key)
      FROM ingest_receipt_event AS receipt
      WHERE receipt.tenant_id = (SELECT tenant_id FROM window)
        AND receipt.received_at >= (SELECT previous_from_at FROM window)
        AND receipt.received_at < (SELECT from_at FROM window)
        AND EXISTS (SELECT 1 FROM ingest_triage AS triage
          WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key
            AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved'))
      AS active_unresolved_previous,
    (SELECT COUNT(DISTINCT r2_key) FROM ingest_triage
      WHERE tenant_id = (SELECT tenant_id FROM window) AND kind = 'duplicate'
        AND first_seen_at >= (SELECT from_at FROM window)
        AND first_seen_at < (SELECT to_at FROM window)) AS deduplicated_payloads,
    (SELECT dead_lettered_payloads FROM receipt_totals) AS dead_lettered_payloads,
    (SELECT external_dependency_failure_payloads FROM receipt_totals) AS external_dependency_failure_payloads
`;

function seed(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'A', '2026-01-01T00:00:00.000Z'),
      ('tenant-b', 'B', '2026-01-01T00:00:00.000Z');
  `);
  receipt(database, "tenant-a", "multi", "2026-08-01T00:00:00.000Z");
  receipt(database, "tenant-a", "dead", "2026-08-02T00:00:00.000Z", { dead: true });
  receipt(database, "tenant-a", "external", "2026-08-03T00:00:00.000Z", { external: true });
  receipt(database, "tenant-a", "both", "2026-08-04T00:00:00.000Z", {
    dead: true,
    external: true,
  });
  receipt(database, "tenant-a", "unresolved", "2026-08-05T00:00:00.000Z");
  receipt(database, "tenant-a", "resolved", "2026-08-06T00:00:00.000Z");
  receipt(database, "tenant-a", "upper-bound", window.to, { dead: true, external: true });
  receipt(database, "tenant-a", "prior-unresolved", "2026-07-01T00:00:00.000Z");
  receipt(database, "tenant-b", "foreign", "2026-08-01T00:00:00.000Z", {
    dead: true,
    external: true,
  });
  report(database, "tenant-a", 1, "multi", "first-child");
  report(database, "tenant-a", 2, "multi", "second-child");
  report(database, "tenant-b", 3, "foreign", "foreign-child");
  triage(database, "tenant-a", "unresolved", "unknown", "2026-08-05T00:00:00.000Z");
  triage(database, "tenant-a", "prior-unresolved", "unknown", "2026-07-01T00:00:00.000Z");
  triage(database, "tenant-a", "resolved", "malformed", "2026-08-06T00:00:00.000Z", {
    resolved: true,
  });
  triage(database, "tenant-a", "multi", "duplicate", "2026-08-01T00:00:00.000Z", {
    reprocessStatus: "resolved",
  });
  triage(database, "tenant-b", "foreign", "duplicate", "2026-08-01T00:00:00.000Z");
}

function receipt(database, tenantId, r2Key, receivedAt, { dead = false, external = false } = {}) {
  database
    .prepare(
      `INSERT INTO ingest_receipt_event
        (tenant_id, r2_key, reporter_domain, received_at, dead_lettered_at,
         external_dependency_failed_at, external_dependency)
       VALUES (?, ?, 'reporter.example.invalid', ?, ?, ?, ?)`,
    )
    .run(
      tenantId,
      `raw/unknown/2026-08-01/${r2Key}.xml`,
      receivedAt,
      dead ? receivedAt : null,
      external ? receivedAt : null,
      external ? "d1" : null,
    );
}

function report(database, tenantId, id, r2Key, externalReportId) {
  database
    .prepare(
      `INSERT INTO report
        (id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
         period_start, period_end, r2_key, schema_generation, received_at, record_count)
       VALUES (?, ?, 'dmarc-aggregate', 'reports@example.invalid', ?, 'example.invalid',
         0, 1, ?, 'rfc9990', '2026-08-01T00:00:00.000Z', 1)`,
    )
    .run(
      tenantId === "tenant-a" ? id : id + 10,
      tenantId,
      externalReportId,
      `raw/unknown/2026-08-01/${r2Key}.xml`,
    );
}

function triage(
  database,
  tenantId,
  r2Key,
  kind,
  receivedAt,
  { resolved = false, reprocessStatus = resolved ? "resolved" : "open" } = {},
) {
  database
    .prepare(
      `INSERT INTO ingest_triage
        (tenant_id, r2_key, kind, report_type_hint, attachment_index, envelope_from, envelope_to,
         received_at, raw_size, sha256, error_code, error_detail, attempt_count, reprocess_status,
         first_seen_at, last_seen_at, resolved_at)
       VALUES (?, ?, ?, 'unknown', 0, 'sender@example.invalid', 'reports@example.invalid',
         ?, 1, ?, 'test', 'test', 1, ?, ?, ?, ?)`,
    )
    .run(
      tenantId,
      `raw/unknown/2026-08-01/${r2Key}.xml`,
      kind,
      receivedAt,
      `${r2Key}`.padEnd(64, "a").slice(0, 64),
      reprocessStatus,
      receivedAt,
      receivedAt,
      resolved ? receivedAt : null,
    );
}
