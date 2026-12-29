import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import type { IngestMessage } from "../../src/shared/types";
import {
  compareDiagnosticsCounters,
  DIAGNOSTICS_COUNTER_COLUMNS,
  diagnosticsCounterDayFor,
  rebuildDiagnosticsCounters,
} from "../../src/storage/diagnostics-counters";
import {
  createD1FailureRetentionDatabase,
  expireFailureReports,
} from "../../src/storage/failure-retention";
import { createD1ReceiptEventDatabase } from "../../src/storage/receipt-events";
import { createD1ReportDatabase, writeFailureReport } from "../../src/storage/report-writer";
import {
  createD1ResolvedArchiveRetentionDatabase,
  maintainResolvedNonReportArchives,
} from "../../src/storage/resolved-archive-retention";
import {
  createD1TriageDatabase,
  type RecordTriageInput,
  recordResolvedDuplicateTriage,
  recordTriage,
  resolveClassifiedTriage,
} from "../../src/storage/triage";
import { copyMigratedDatabase } from "../support/migrated-d1";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
  }
}

function database(): D1Database {
  if (!env.DB) throw new Error("required test database binding is missing");
  return env.DB;
}

beforeAll(async () => copyMigratedDatabase(database()));

const counterWindow = { previousFromDay: "2026-08-01", fromDay: "2026-09-01", toDay: "2026-10-01" };

it("keeps both windows exact through real interleaved storage writes, retries and both retention modules", async () => {
  const db = database();
  const tenantId = "tenant-counter-interleaving";
  await db
    .prepare(
      "INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, 'Counter test', '2026-08-01T00:00:00.000Z')",
    )
    .bind(tenantId)
    .run();
  await db
    .prepare(`INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES (?, 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', 'synthetic-counter-token', 1)`)
    .bind(tenantId)
    .run();
  const receipts = createD1ReceiptEventDatabase(db);
  const triage = createD1TriageDatabase(db);
  const message = counterMessage(
    tenantId,
    "raw/dmarc-failure/2026-09-01/interleaved.eml",
    "2026-09-01T23:59:59.999Z",
  );
  const equal = async () => {
    const result = await compareDiagnosticsCounters(db, tenantId, counterWindow);
    for (const value of [result.current, result.previous]) {
      expect(value.differences).toEqual(
        Object.fromEntries(DIAGNOSTICS_COUNTER_COLUMNS.map((column) => [column, 0])),
      );
    }
    return result;
  };
  const step = async (operation: Promise<unknown>) => {
    await operation;
    return equal();
  };
  const writeChild = (id: number) =>
    writeFailureReport(
      createD1ReportDatabase(db),
      {
        tenantId,
        r2Key: message.r2Key,
        receivedAt: message.receivedAt,
        rawSize: 1,
        sha256: "b".repeat(64),
        envelopeFrom: message.envelopeFrom,
        warnings: [],
        report: {
          feedbackType: "auth-failure",
          authFailure: ["dmarc"],
          identityAlignment: null,
          deliveryResult: "reject",
          reportedDomain: "example.invalid",
          sourceIp: "192.0.2.8",
          arrivalDate: null,
          originalEnvelopeId: `synthetic-child-${id}`,
          originalMailFromDomain: null,
          originalRcptToDomain: null,
          dkimDomain: null,
          dkimSelector: null,
          dkimIdentityDomain: null,
          spfDns: null,
          schemaGeneration: "rfc9991",
        },
      },
      { idGenerator: () => id },
    );

  // Children and triage can arrive before the receipt, and must become visible with it.
  await step(writeChild(801));
  await step(
    recordResolvedDuplicateTriage(triage, {
      ...triageInput(message, 0, "2026-09-03T00:00:00.000Z"),
      detectedReportType: "dmarc-failure",
    }),
  );
  const earlier = await step(
    recordResolvedDuplicateTriage(triage, {
      ...triageInput(message, 1, "2026-08-31T23:59:59.999Z"),
      detectedReportType: "dmarc-failure",
    }),
  );
  expect(earlier.previous.authoritative.deduplicated_payloads).toBe(1);
  expect(earlier.current.authoritative.deduplicated_payloads).toBe(0);
  await step(receipts.recordReceived(message));
  await step(receipts.recordReceived(message));
  const children = await step(writeChild(802));
  expect(children.current.authoritative.tenant_attributed_received_payloads).toBe(1);
  expect(children.current.authoritative.payloads_with_accepted_report_children).toBe(1);
  expect(children.current.authoritative.accepted_report_children).toBe(2);
  await step(receipts.recordParsedIfStored(message, "2026-09-04T00:00:00.000Z"));
  await step(recordTriage(triage, triageInput(message, 2, "2026-09-04T00:00:00.000Z")));
  await step(recordTriage(triage, triageInput(message, 3, "2026-09-04T01:00:00.000Z")));
  const partiallyResolved = await step(
    resolveClassifiedTriage(triage, {
      tenantId,
      r2Key: message.r2Key,
      attachmentIndex: 2,
      resolvedAt: "2026-09-05T00:00:00.000Z",
    }),
  );
  expect(partiallyResolved.current.authoritative.active_unresolved).toBe(1);
  const row = await db
    .prepare(
      "SELECT id FROM ingest_triage WHERE tenant_id = ? AND r2_key = ? AND attachment_index = 2",
    )
    .bind(tenantId, message.r2Key)
    .first<{ id: number }>();
  if (!row) throw new Error("triage row missing");
  await expect(
    triage.all({
      sql: `UPDATE ingest_triage SET requested_report_type = ?, reprocess_status = 'requested',
              last_seen_at = ?, resolved_at = NULL WHERE tenant_id = ? AND id = ? RETURNING id`,
      params: ["dmarc-failure", "2026-09-06T00:00:00.000Z", tenantId, row.id],
    }),
  ).resolves.toEqual([{ id: row.id }]);
  await equal();
  // Reclassification upserts and reopens an existing classification row.
  await step(
    recordTriage(triage, {
      ...triageInput(message, 2, "2026-09-06T01:00:00.000Z"),
      detectedReportType: "dmarc-failure",
    }),
  );
  await step(receipts.recordExternalDependencyFailure(message, "r2", "2026-09-06T02:00:00.000Z"));
  await step(receipts.recordExternalDependencyFailure(message, "r2", "2026-09-06T02:00:00.000Z"));
  const failed = await step(receipts.recordDeadLetter(message, "2026-09-06T03:00:00.000Z"));
  expect(failed.current.authoritative.dead_lettered_payloads).toBe(1);
  expect(failed.current.authoritative.external_dependency_failure_payloads).toBe(1);

  const deleted: string[] = [];
  const archive = {
    async delete(key: string) {
      deleted.push(key);
    },
  };
  const expired = await expireFailureReports({
    database: createD1FailureRetentionDatabase(db),
    archive,
    tenantId,
    now: new Date("2026-09-20T00:00:00.000Z"),
  });
  expect(expired.purgedReportIds).toEqual([801, 802]);
  const afterPurge = await equal();
  expect(afterPurge.current.authoritative.accepted_report_children).toBe(0);
  expect(afterPurge.previous.authoritative.deduplicated_payloads).toBe(0);
  await step(receipts.deleteBefore("2026-10-01T00:00:00.000Z"));

  const nonReport = counterMessage(
    tenantId,
    "raw/unknown/2026-08-01/non-report.eml",
    "2026-08-01T00:00:00.000Z",
  );
  await step(recordTriage(triage, triageInput(nonReport, 0, nonReport.receivedAt)));
  await step(receipts.recordReceived(nonReport));
  const retained = await maintainResolvedNonReportArchives({
    database: createD1ResolvedArchiveRetentionDatabase(db),
    archive,
    now: new Date("2026-12-01T00:00:00.000Z"),
  });
  expect(retained.lifecycleDeleted).toBe(1);
  expect(deleted).toContain(nonReport.r2Key);
  await equal();

  // Real D1 metadata, atomic repair and the exact exclusive boundary.
  const repaired = await rebuildDiagnosticsCounters(db, tenantId, "2026-08-01", "2026-10-01");
  expect(repaired.rowsWritten).toBeGreaterThanOrEqual(61);
  await equal();
});

it("matches SQL and TypeScript days in the Workers pool for stored timestamp forms", async () => {
  for (const timestamp of [
    "2026-09-01T23:59:59.999Z",
    "2026-09-02T01:00:00+02:00",
    "2026-09-01 12:30:45",
  ]) {
    const row = await database()
      .prepare("SELECT strftime('%Y-%m-%d', ?) AS day")
      .bind(timestamp)
      .first<{ day: string }>();
    expect(row?.day).toBe(diagnosticsCounterDayFor(timestamp));
  }
});

function counterMessage(tenantId: string, r2Key: string, receivedAt: string): IngestMessage {
  return {
    tenantId,
    r2Key,
    receivedAt,
    reportTypeHint: "unknown",
    envelopeFrom: "reports@receiver.invalid",
    envelopeTo: "reports@example.invalid",
    messageId: null,
    rawSize: 1,
    sha256: "b".repeat(64),
    ingestOrigin: "smtp",
  };
}

function triageInput(
  message: IngestMessage,
  attachmentIndex: number,
  observedAt: string,
): RecordTriageInput {
  return {
    message,
    attachmentIndex,
    observedAt,
    policyDomain: "example.invalid",
    kind: "unknown",
    detectedReportType: null,
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: "synthetic-classification",
    errorDetail: "Synthetic classification",
    attempts: 1,
  };
}

it("proves AFTER INSERT UPDATE DELETE triggers and ignored/upsert semantics in the Workers D1 pool", async () => {
  const db = database();
  await db.batch([
    db.prepare(
      "CREATE TABLE diagnostics_trigger_probe (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
    ),
    db.prepare(
      "CREATE TABLE diagnostics_trigger_events (kind TEXT NOT NULL, old_value INTEGER, new_value INTEGER)",
    ),
    db.prepare(`CREATE TRIGGER diagnostics_probe_insert AFTER INSERT ON diagnostics_trigger_probe
      BEGIN INSERT INTO diagnostics_trigger_events VALUES ('insert', NULL, NEW.value); END`),
    db.prepare(`CREATE TRIGGER diagnostics_probe_update AFTER UPDATE ON diagnostics_trigger_probe
      BEGIN INSERT INTO diagnostics_trigger_events VALUES ('update', OLD.value, NEW.value); END`),
    db.prepare(`CREATE TRIGGER diagnostics_probe_delete AFTER DELETE ON diagnostics_trigger_probe
      BEGIN INSERT INTO diagnostics_trigger_events VALUES ('delete', OLD.value, NULL); END`),
  ]);
  await db.prepare("INSERT INTO diagnostics_trigger_probe VALUES (1, 10)").run();
  await db.prepare("INSERT OR IGNORE INTO diagnostics_trigger_probe VALUES (1, 99)").run();
  await db
    .prepare("INSERT INTO diagnostics_trigger_probe VALUES (1, 99) ON CONFLICT DO NOTHING")
    .run();
  const updated = await db
    .prepare("UPDATE diagnostics_trigger_probe SET value = 20 WHERE id = 1")
    .run();
  // D1 metadata includes the trigger write, so source-row guards cannot use === 1.
  expect(updated.meta.changes).toBe(2);
  await db
    .prepare(
      "INSERT INTO diagnostics_trigger_probe VALUES (1, 30) ON CONFLICT(id) DO UPDATE SET value = excluded.value",
    )
    .run();
  await db.prepare("DELETE FROM diagnostics_trigger_probe WHERE id = 1").run();
  expect(
    (
      await db
        .prepare("SELECT kind, old_value, new_value FROM diagnostics_trigger_events ORDER BY rowid")
        .all()
    ).results,
  ).toEqual([
    { kind: "insert", old_value: null, new_value: 10 },
    { kind: "update", old_value: 10, new_value: 20 },
    { kind: "update", old_value: 20, new_value: 30 },
    { kind: "delete", old_value: 30, new_value: null },
  ]);
});
