import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import type { IngestMessage } from "../../src/shared/types";
import {
  compareDiagnosticsCounters,
  DIAGNOSTICS_COUNTER_COLUMNS,
  type DiagnosticsCounterColumn,
  type DiagnosticsCounterValues,
  diagnosticsDayWindowFor,
} from "../../src/storage/diagnostics-counters";
import {
  createD1FailureRetentionDatabase,
  purgeFailureReport,
} from "../../src/storage/failure-retention";
import { createD1ReceiptEventDatabase } from "../../src/storage/receipt-events";
import {
  createD1ReportDatabase,
  type FailureReportInput,
  writeFailureReport,
} from "../../src/storage/report-writer";
import {
  createD1ResolvedArchiveRetentionDatabase,
  maintainResolvedNonReportArchives,
} from "../../src/storage/resolved-archive-retention";
import {
  createD1TriageDatabase,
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

const window = diagnosticsDayWindowFor(new Date("2026-09-30T12:00:00.000Z"), 30);

beforeAll(async () => copyMigratedDatabase(database()));

describe("diagnostics counter trigger writer seams", () => {
  it("keeps receipt retries, annotations, and lifecycle deletion in the projection", async () => {
    const tenantId = "diagnostics-receipt-seam";
    await addTenant(tenantId);
    const receipts = createD1ReceiptEventDatabase(database());
    const message = ingestMessage(tenantId, "raw/unknown/2026-09-10/receipt.eml");

    await expect(
      receipts.recordExternalDependencyFailure(message, "r2", "2026-09-10T00:00:00.000Z"),
    ).rejects.toThrow("receipt event must exist before its processing outcome is recorded");
    await receipts.recordReceived(message);
    await receipts.recordReceived(message);
    await assertInvariant(tenantId, { tenant_attributed_received_payloads: 1 });

    await receipts.recordExternalDependencyFailure(message, "r2", "2026-09-10T00:01:00.000Z");
    await receipts.recordDeadLetter(message, "2026-09-10T00:02:00.000Z");
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 1,
      dead_lettered_payloads: 1,
      external_dependency_failure_payloads: 1,
    });

    const preReceiptDlq = ingestMessage(tenantId, "raw/unknown/2026-09-10/pre-receipt-dlq.eml");
    await receipts.recordDeadLetter(preReceiptDlq, "2026-09-10T00:03:00.000Z");
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 2,
      dead_lettered_payloads: 2,
      external_dependency_failure_payloads: 1,
    });

    await expect(receipts.deleteBefore("2027-01-01T00:00:00.000Z")).resolves.toBe(2);
    await assertInvariant(tenantId);
  });

  it("counts report children regardless of receipt arrival order and removes a retained failure report", async () => {
    const tenantId = "diagnostics-report-seam";
    await addTenant(tenantId);
    await database()
      .prepare(
        `INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES (?, 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'test-token', 1)`,
      )
      .bind(tenantId)
      .run();
    const reports = createD1ReportDatabase(database());
    const receipts = createD1ReceiptEventDatabase(database());
    const beforeReceipt = ingestMessage(tenantId, "raw/dmarc-failure/2026-09-10/before.eml");
    const afterReceipt = ingestMessage(tenantId, "raw/dmarc-failure/2026-09-10/after.eml");

    const first = await writeFailureReport(reports, failureInput(beforeReceipt), {
      idGenerator: () => 701,
    });
    expect(first).toEqual({ status: "stored", reportId: 701 });
    await assertInvariant(tenantId);

    await receipts.recordReceived(beforeReceipt);
    await receipts.recordReceived(afterReceipt);
    const second = await writeFailureReport(reports, failureInput(afterReceipt), {
      idGenerator: () => 702,
    });
    expect(second).toEqual({ status: "stored", reportId: 702 });
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 2,
      payloads_with_accepted_report_children: 2,
      accepted_report_children: 2,
    });

    const removed: string[] = [];
    await expect(
      purgeFailureReport({
        database: createD1FailureRetentionDatabase(database()),
        archive: { delete: async (key) => void removed.push(key) },
        tenantId,
        reportId: 701,
      }),
    ).resolves.toEqual({ status: "purged", reportId: 701 });
    expect(removed).toEqual([beforeReceipt.r2Key]);
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 2,
      payloads_with_accepted_report_children: 1,
      accepted_report_children: 1,
    });
  });

  it("keeps triage reclassification, resolve and reopen, duplicate-minimum movement, and archive retention exact", async () => {
    const tenantId = "diagnostics-triage-seam";
    await addTenant(tenantId);
    const message = ingestMessage(tenantId, "raw/unknown/2026-09-10/triage.eml");
    const receipts = createD1ReceiptEventDatabase(database());
    const triage = createD1TriageDatabase(database());
    await receipts.recordReceived(message);
    await recordTriage(triage, triageInput(message, "unknown", 0, "2026-09-10T00:01:00.000Z"));
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 1,
      active_unresolved: 1,
    });

    const row = await database()
      .prepare(
        "SELECT id FROM ingest_triage WHERE tenant_id = ? AND r2_key = ? AND attachment_index = 0",
      )
      .bind(tenantId, message.r2Key)
      .first<{ id: number }>();
    if (row === null) throw new Error("triage test row was not stored");
    await expect(
      triage.all({
        sql: `UPDATE ingest_triage SET requested_report_type = ?, reprocess_status = 'requested',
              last_seen_at = ?, resolved_at = NULL WHERE tenant_id = ? AND id = ? RETURNING id`,
        params: ["dmarc-aggregate", "2026-09-11T00:00:00.000Z", tenantId, row.id],
      }),
    ).resolves.toEqual([{ id: row.id }]);
    await resolveClassifiedTriage(triage, {
      tenantId,
      r2Key: message.r2Key,
      attachmentIndex: 0,
      resolvedAt: "2026-09-12T00:00:00.000Z",
    });
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 1,
      resolved_classification_records: 1,
    });

    await recordTriage(triage, triageInput(message, "unknown", 0, "2026-09-13T00:00:00.000Z"));
    await database()
      .prepare(
        "UPDATE ingest_triage SET kind = 'duplicate', error_code = 'duplicate-report' WHERE tenant_id = ? AND id = ?",
      )
      .bind(tenantId, row.id)
      .run();
    await recordResolvedDuplicateTriage(triage, {
      message,
      policyDomain: "example.invalid",
      detectedReportType: "unknown",
      attachmentIndex: 1,
      attempts: 1,
      observedAt: "2026-09-08T00:00:00.000Z",
    });
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 1,
      active_unresolved: 1,
      resolved_classification_records: 1,
      deduplicated_payloads: 1,
    });
    await expect(counterAt(tenantId, "2026-09-08", "deduplicated_payloads")).resolves.toBe(1);

    // There is no single-row retention operation for a duplicate outcome. This direct
    // applied-schema deletion exercises the DELETE trigger's OLD-row earliest-day move.
    await database()
      .prepare(
        "DELETE FROM ingest_triage WHERE tenant_id = ? AND r2_key = ? AND attachment_index = 1",
      )
      .bind(tenantId, message.r2Key)
      .run();
    await assertInvariant(tenantId, {
      tenant_attributed_received_payloads: 1,
      active_unresolved: 1,
      deduplicated_payloads: 1,
    });
    await expect(counterAt(tenantId, "2026-09-08", "deduplicated_payloads")).resolves.toBe(0);
    await expect(counterAt(tenantId, "2026-09-10", "deduplicated_payloads")).resolves.toBe(1);

    const deleted: string[] = [];
    await expect(
      maintainResolvedNonReportArchives({
        database: createD1ResolvedArchiveRetentionDatabase(database()),
        archive: { delete: async (key) => void deleted.push(key) },
        now: new Date("2027-01-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({ rawDeleted: 1, lifecycleDeleted: 1 });
    expect(deleted).toEqual([message.r2Key]);
    await assertInvariant(tenantId);
  });
});

async function assertInvariant(
  tenantId: string,
  expected: Partial<DiagnosticsCounterValues> = {},
): Promise<void> {
  const comparison = await compareDiagnosticsCounters(database(), tenantId, window);
  const zero = emptyCounters();
  expect(comparison.current.differences).toEqual(zero);
  expect(comparison.previous.differences).toEqual(zero);
  expect(comparison.current.projected).toEqual({ ...zero, ...expected });
}

async function counterAt(
  tenantId: string,
  day: string,
  column: DiagnosticsCounterColumn,
): Promise<number> {
  const row = await database()
    .prepare(
      `SELECT ${column} AS value FROM diagnostics_daily_counters WHERE tenant_id = ? AND day = ?`,
    )
    .bind(tenantId, day)
    .first<{ value: number }>();
  return row?.value ?? 0;
}

function emptyCounters(): DiagnosticsCounterValues {
  return Object.fromEntries(
    DIAGNOSTICS_COUNTER_COLUMNS.map((column) => [column, 0]),
  ) as DiagnosticsCounterValues;
}

async function addTenant(tenantId: string): Promise<void> {
  await database()
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(tenantId, tenantId, "2026-01-01T00:00:00.000Z")
    .run();
}

function ingestMessage(tenantId: string, r2Key: string): IngestMessage {
  return {
    tenantId,
    r2Key,
    reportTypeHint: "unknown",
    envelopeFrom: "reporter@example.invalid",
    envelopeTo: "reports@example.invalid",
    messageId: null,
    receivedAt: "2026-09-10T00:00:00.000Z",
    rawSize: 12,
    sha256: "a".repeat(64),
    ingestOrigin: "smtp",
  };
}

function failureInput(message: IngestMessage): FailureReportInput {
  return {
    tenantId: message.tenantId,
    r2Key: message.r2Key,
    receivedAt: message.receivedAt,
    rawSize: message.rawSize,
    sha256: message.sha256,
    envelopeFrom: message.envelopeFrom,
    warnings: [],
    report: {
      feedbackType: "auth-failure",
      authFailure: ["dmarc"],
      identityAlignment: null,
      deliveryResult: "reject",
      reportedDomain: "example.invalid",
      sourceIp: "192.0.2.1",
      arrivalDate: "Thu, 10 Sep 2026 00:00:00 +0000",
      originalEnvelopeId: message.r2Key,
      originalMailFromDomain: "sender.example.invalid",
      originalRcptToDomain: "recipient.example.invalid",
      dkimDomain: "signing.example.invalid",
      dkimSelector: "test",
      dkimIdentityDomain: "identity.example.invalid",
      spfDns: null,
      schemaGeneration: "rfc9991",
    },
  };
}

function triageInput(
  message: IngestMessage,
  kind: "unknown",
  attachmentIndex: number,
  observedAt: string,
) {
  return {
    message,
    policyDomain: "example.invalid",
    kind,
    detectedReportType: "unknown" as const,
    attachmentIndex,
    attachmentFilename: null,
    attachmentContentType: null,
    errorCode: "unclassified-payload",
    errorDetail: "synthetic triage outcome",
    attempts: 1,
    observedAt,
  };
}

function database(): D1Database {
  if (env.DB === undefined) throw new Error("required D1 binding is missing");
  return env.DB;
}
