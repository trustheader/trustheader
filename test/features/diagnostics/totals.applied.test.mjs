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
  return database
    .prepare(totalsSql())
    .get(window.tenantId, window.previousFrom, window.from, window.to);
}

function totalsSql() {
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

function triage(database, key, timestamp, attachmentIndex) {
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
      window.tenantId,
      `raw/unknown/${key}.xml`,
      attachmentIndex,
      timestamp,
      `${key}${String(attachmentIndex)}`.padEnd(64, "a").slice(0, 64),
      timestamp,
      timestamp,
    );
}
