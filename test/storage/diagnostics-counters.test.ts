import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { URL } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  compareDiagnosticsCounters,
  DIAGNOSTICS_COUNTER_COLUMNS,
  diagnosticsCounterDayFor,
  diagnosticsDayWindowFor,
  rebuildDiagnosticsCounters,
} from "../../src/storage/diagnostics-counters";
import type { SqlCommand } from "../../src/storage/report-writer";

const migration = readFileSync(
  new URL("../../migrations/0085_diagnostics_daily_counters.sql", import.meta.url),
  "utf8",
);
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const window = { previousFromDay: "2026-08-01", fromDay: "2026-09-01", toDay: "2026-10-01" };

function fixture(seed = "") {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec(`
    CREATE TABLE tenant (tenant_id TEXT PRIMARY KEY);
    INSERT INTO tenant VALUES ('tenant-example'), ('other-example');
    CREATE TABLE ingest_receipt_event (
      id INTEGER PRIMARY KEY, tenant_id TEXT, r2_key TEXT, received_at TEXT,
      dead_lettered_at TEXT, external_dependency_failed_at TEXT, UNIQUE (tenant_id, r2_key));
    CREATE TABLE report (id INTEGER PRIMARY KEY, tenant_id TEXT, r2_key TEXT);
    CREATE TABLE ingest_triage (
      id INTEGER PRIMARY KEY, tenant_id TEXT, r2_key TEXT, kind TEXT, attachment_index INTEGER,
      first_seen_at TEXT, resolved_at TEXT, reprocess_status TEXT,
      UNIQUE (tenant_id, r2_key, kind, attachment_index));
    ${seed}
  `);
  sqlite.exec(migration);
  function prepare(sql: string, params: readonly unknown[] = []): D1PreparedStatement {
    return {
      bind: (...values: unknown[]) => prepare(sql, values),
      first: async () => sqlite.prepare(sql).get(...(params as SQLInputValue[])) ?? null,
      all: async () => {
        throw new Error("unused adapter all");
      },
      raw: async () => {
        throw new Error("unused adapter raw");
      },
      run: async () => {
        throw new Error("unused adapter run");
      },
      sql,
      params,
    } as D1PreparedStatement;
  }
  const db = {
    prepare,
    async batch(statements: D1PreparedStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          const command = statement as D1PreparedStatement & SqlCommand;
          const prepared = sqlite.prepare(command.sql);
          const rows = prepared.all(...(command.params as SQLInputValue[]));
          const written = /^\s*(?:DELETE|WITH RECURSIVE)/.test(command.sql)
            ? Number(sqlite.prepare("SELECT changes() AS n").get()?.n)
            : 0;
          return { success: true, results: rows, meta: { rows_written: written } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as D1Database;
  const rows = () =>
    sqlite.prepare("SELECT * FROM diagnostics_daily_counters ORDER BY tenant_id, day").all();
  const equal = async () => {
    const days = sqlite
      .prepare(`SELECT day FROM diagnostics_daily_counters
      UNION SELECT strftime('%Y-%m-%d', received_at) FROM ingest_receipt_event
      UNION SELECT strftime('%Y-%m-%d', first_seen_at) FROM ingest_triage
      UNION SELECT strftime('%Y-%m-%d', resolved_at) FROM ingest_triage WHERE resolved_at IS NOT NULL`)
      .all();
    for (const tenant of ["tenant-example", "other-example"]) {
      const comparison = await compareDiagnosticsCounters(db, tenant, window);
      for (const value of [comparison.current, comparison.previous]) {
        expect(value.differences).toEqual(
          Object.fromEntries(DIAGNOSTICS_COUNTER_COLUMNS.map((column) => [column, 0])),
        );
      }
      // Window totals alone could conceal a move to the wrong day within a window.
      for (const row of days) {
        const day = String(row.day);
        const toDay = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
        const daily = await compareDiagnosticsCounters(db, tenant, {
          previousFromDay: day,
          fromDay: day,
          toDay,
        });
        expect(daily.current.differences).toEqual(
          Object.fromEntries(DIAGNOSTICS_COUNTER_COLUMNS.map((column) => [column, 0])),
        );
      }
    }
  };
  return { sqlite, db, rows, equal };
}

it("matches SQL UTC day derivation for writer ISO timestamps, offsets and SQLite UTC forms", () => {
  const { sqlite } = fixture();
  for (const timestamp of [
    "2026-09-01T00:00:00.000Z",
    "2026-09-01T23:59:59.999Z",
    "2026-09-02T01:00:00+02:00",
    "2026-08-31T23:00:00-02:00",
    "2026-09-01T12:30:45Z",
    "2026-09-01 12:30:45",
    "2026-09-01 12:30:45.123",
    "2026-09-01",
  ]) {
    expect(diagnosticsCounterDayFor(timestamp)).toBe(
      sqlite.prepare("SELECT strftime('%Y-%m-%d', ?) AS day").get(timestamp)?.day,
    );
  }
  expect(diagnosticsDayWindowFor(new Date("2026-09-19T15:42:10Z"), 30)).toEqual({
    previousFromDay: "2026-07-22",
    fromDay: "2026-08-21",
    toDay: "2026-09-20",
  });
  expect(() => diagnosticsCounterDayFor("invalid")).toThrow();
  expect(() => diagnosticsDayWindowFor(new Date(), 0)).toThrow();
});

const seed = `
  INSERT INTO ingest_receipt_event VALUES (1,'tenant-example','payload','2026-09-01T00:00:00.000Z','2026-09-02', '2026-09-02');
  INSERT INTO report VALUES (1,'tenant-example','payload'),(2,'tenant-example','payload');
  INSERT INTO ingest_triage VALUES (1,'tenant-example','payload','duplicate',0,'2026-09-02T00:00:00.000Z',NULL,'pending'),
    (2,'tenant-example','payload','duplicate',1,'2026-08-31T23:00:00.000Z','2026-09-02T00:00:00.000Z','resolved'),
    (3,'other-example','orphan','duplicate',0,'2026-09-01T00:00:00.000Z',NULL,NULL);
`;

it("backfills retained multi-tenant history identically to rebuild using the same SQL definition", async () => {
  const module = readFileSync(
    new URL("../../src/storage/diagnostics-counters.ts", import.meta.url),
    "utf8",
  );
  const sharedSql = module.match(/const authoritativeContributions = `([\s\S]*?)`;/)?.[1]?.trim();
  expect(sharedSql).toBeTruthy();
  expect(migration).toContain(sharedSql);
  const { db, rows, equal } = fixture(seed);
  await equal();
  const nonzero = () =>
    rows().filter((row) => DIAGNOSTICS_COUNTER_COLUMNS.some((column) => row[column] !== 0));
  const backfill = nonzero();
  for (const tenant of ["tenant-example", "other-example"])
    await rebuildDiagnosticsCounters(db, tenant, "2026-08-01", "2026-10-01");
  expect(nonzero()).toEqual(backfill);
  await equal();
});

it("maintains signed predicate deltas across identity moves, earliest deletion, null status and every arrival order", async () => {
  const { sqlite, equal } = fixture();
  const operations = [
    "INSERT INTO report VALUES (1,'tenant-example','payload')",
    "INSERT INTO ingest_triage VALUES (1,'tenant-example','payload','duplicate',0,'2026-09-02T00:00:00Z',NULL,'pending')",
    "INSERT INTO ingest_triage VALUES (2,'tenant-example','payload','duplicate',1,'2026-08-31T00:00:00Z',NULL,'pending')",
    "INSERT INTO ingest_receipt_event VALUES (1,'tenant-example','payload','2026-09-01T00:00:00Z',NULL,NULL)",
    "INSERT OR IGNORE INTO ingest_receipt_event VALUES (2,'tenant-example','payload','2026-09-02T00:00:00Z',NULL,NULL)",
    "INSERT INTO report VALUES (2,'tenant-example','payload')",
    "UPDATE ingest_triage SET resolved_at = '2026-09-03T00:00:00Z', reprocess_status = 'resolved' WHERE id = 1",
    "UPDATE ingest_triage SET reprocess_status = NULL WHERE id = 2",
    "UPDATE ingest_triage SET reprocess_status = 'pending', resolved_at = NULL WHERE id = 1",
    "UPDATE ingest_triage SET kind = 'unknown' WHERE id = 2",
    "UPDATE ingest_triage SET kind = 'duplicate', first_seen_at = '2026-08-30T00:00:00Z' WHERE id = 2",
    "DELETE FROM ingest_triage WHERE id = 2",
    "UPDATE ingest_receipt_event SET received_at = '2026-08-29T23:00:00-02:00', dead_lettered_at = '2026-09-01', external_dependency_failed_at = '2026-09-02'",
    "UPDATE report SET tenant_id = 'other-example', r2_key = 'moved' WHERE id = 1",
    "UPDATE ingest_triage SET tenant_id = 'other-example', r2_key = 'moved' WHERE id = 1",
    "UPDATE ingest_receipt_event SET tenant_id = 'other-example', r2_key = 'moved' WHERE id = 1",
    "UPDATE ingest_receipt_event SET dead_lettered_at = NULL, external_dependency_failed_at = NULL",
    "DELETE FROM ingest_receipt_event",
    "INSERT INTO ingest_receipt_event VALUES (3,'other-example','moved','2026-09-04T00:00:00Z',NULL,NULL)",
    "DELETE FROM report",
    "DELETE FROM ingest_triage",
    "DELETE FROM ingest_receipt_event",
  ];
  for (const sql of operations) {
    sqlite.exec(sql);
    await equal();
  }
});

it("repairs only the exclusive tenant/day range and reports pre-repair differences without compare writes", async () => {
  const { sqlite, db, rows, equal } = fixture(seed);
  sqlite.exec(
    "UPDATE diagnostics_daily_counters SET active_unresolved = active_unresolved + 5 WHERE tenant_id = 'tenant-example' AND day = '2026-09-01'",
  );
  const beforeCompare = rows();
  const difference = await compareDiagnosticsCounters(db, "tenant-example", window);
  expect(difference.current.differences.active_unresolved).toBe(-5);
  expect(rows()).toEqual(beforeCompare);
  const untouched = rows().filter(
    (row) => row.tenant_id !== "tenant-example" || row.day !== "2026-09-01",
  );
  const result = await rebuildDiagnosticsCounters(db, "tenant-example", "2026-09-01", "2026-09-02");
  expect(result.differences.active_unresolved).toBe(-5);
  expect(result.rowsWritten).toBe(1);
  expect(
    rows().filter((row) => row.tenant_id !== "tenant-example" || row.day !== "2026-09-01"),
  ).toEqual(untouched);
  await equal();
  await expect(
    rebuildDiagnosticsCounters(db, "tenant-example", "2026-09-02", "2026-09-02"),
  ).rejects.toThrow();
});
