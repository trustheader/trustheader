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
  it("keeps receipt totals, annotations, report children, and unresolved windows tenant-scoped", () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      seed(database);

      expect(loadTotals(database, window.tenantId)).toEqual({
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

      expect(loadTotals(database, "tenant-empty")).toEqual({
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

function totalsSql() {
  const source = readFileSync(
    join(repositoryRoot, "src", "features", "diagnostics", "repository.ts"),
    "utf8",
  );
  const match = source.match(/const totalsSql = `([\s\S]*?)`;/u);
  if (match?.[1] === undefined) throw new Error("diagnostics totals SQL was not found");
  return match[1];
}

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
