import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1DiagnosticsRepository } from "../../src/features/diagnostics";
import { copyMigratedDatabase } from "../support/migrated-d1";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
  }
}

beforeAll(async () => {
  await copyMigratedDatabase(required(env.DB));
});

describe("diagnostics repository against the applied schema", () => {
  it("executes every tenant-scoped diagnostics query against stored outcomes", async () => {
    const database = required(env.DB);
    const tenantId = "tenant-diagnostics-schema";
    await database
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Diagnostics schema tenant", "2026-07-01T00:00:00.000Z")
      .run();
    await database
      .prepare(
        `INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        tenantId,
        "example.invalid",
        "2026-07-01T00:00:00.000Z",
        "central",
        "token",
        1,
        tenantId,
        "active-zero.invalid",
        "2026-07-01T00:00:00.000Z",
        "central",
        "token-zero",
        1,
        tenantId,
        "inactive.invalid",
        "2026-07-01T00:00:00.000Z",
        "central",
        "token-inactive",
        0,
      )
      .run();
    await database.batch(
      ["malformed", "unknown", "duplicate", "rollup-failed"].map((kind, index) =>
        database
          .prepare(
            `INSERT INTO ingest_triage (
              tenant_id, r2_key, kind, report_type_hint, detected_report_type,
              requested_report_type, attachment_index, attachment_filename,
              attachment_content_type, envelope_from, envelope_to, message_id,
              received_at, raw_size, sha256, error_code, error_detail, attempt_count,
              reprocess_status, first_seen_at, last_seen_at, resolved_at
            ) VALUES (?, ?, ?, 'unknown', NULL, NULL, ?, NULL, NULL, ?, ?, NULL,
              ?, 1, ?, ?, ?, 1, 'pending', ?, ?, NULL)`,
          )
          .bind(
            tenantId,
            `archive/${String(index)}`,
            kind,
            index,
            "sender@example.invalid",
            "reports@example.invalid",
            "2026-08-01T00:00:00.000Z",
            `digest-${String(index)}`,
            `${kind}-code`,
            `${kind} detail`,
            "2026-08-01T00:00:00.000Z",
            "2026-08-01T00:00:00.000Z",
          ),
      ),
    );
    await database.batch(
      [
        [
          "archive/0",
          "receiver.invalid",
          "2026-08-01T00:00:00.000Z",
          "2026-08-01T00:01:00.000Z",
          null,
          null,
        ],
        [
          "archive/1",
          "receiver.invalid",
          "2026-08-02T00:00:00.000Z",
          null,
          "2026-08-02T00:01:00.000Z",
          "r2",
        ],
      ].map(([key, reporter, receivedAt, parsedAt, failedAt, dependency]) =>
        database
          .prepare(
            `INSERT INTO ingest_receipt_event
              (tenant_id, r2_key, reporter_domain, received_at, parsed_at,
               external_dependency_failed_at, external_dependency,
               diagnostics_provenance_category)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            tenantId,
            key,
            reporter,
            receivedAt,
            parsedAt,
            failedAt,
            dependency,
            key === "archive/1" ? "standards-shaped-parser-routing-gap" : "unavailable",
          ),
      ),
    );
    await database
      .prepare(
        `UPDATE ingest_triage
         SET reprocess_status = 'resolved', resolved_at = '2026-08-03T00:00:00.000Z'
         WHERE tenant_id = ? AND r2_key = 'archive/0'`,
      )
      .bind(tenantId)
      .run();
    await database
      .prepare(
        `UPDATE ingest_triage
         SET reconciliation_target_type = 'tlsrpt'
         WHERE tenant_id = ? AND r2_key = 'archive/1'`,
      )
      .bind(tenantId)
      .run();
    await database
      .prepare(
        `UPDATE ingest_triage SET r2_key = 'archive/1'
         WHERE tenant_id = ? AND r2_key = 'archive/2'`,
      )
      .bind(tenantId)
      .run();
    await database
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (?, 'dmarc-aggregate', NULL, ?, 'report-1', ?, 1, 2, 'archive/0',
          'rfc9990', '2026-08-01T00:00:00.000Z', 1)`,
      )
      .bind(tenantId, "receiver@example.invalid", "example.invalid")
      .run();

    const diagnostics = await createD1DiagnosticsRepository(required(env.DB)).load(tenantId, {
      previousFrom: "2026-06-21T00:00:00.000Z",
      from: "2026-07-21T00:00:00.000Z",
      to: "2026-08-20T00:00:00.000Z",
    });

    expect(diagnostics.totals).toEqual({
      tenantAttributedReceivedPayloads: 2,
      payloadsWithAcceptedReportChildren: 1,
      payloadAcceptanceRate: 50,
      activeUnresolvedPayloads: { currentWindow: 1, previousWindow: 0 },
      acceptedReportChildren: 1,
      resolvedClassificationRecords: 1,
    });
    expect(diagnostics.activeUnresolvedByProvenance).toEqual({
      "campaign-operator": 0,
      "structurally-invalid-non-report": 0,
      "standards-shaped-parser-routing-gap": 1,
      unavailable: 0,
    });
    expect(diagnostics.lifecycleAnnotations).toEqual({
      deduplicatedPayloads: 1,
      deadLetteredPayloads: 0,
      externalDependencyFailurePayloads: 1,
    });
    expect(diagnostics.retainedPayloadClasses).toEqual({
      standardsShapedNoStoredChild: 1,
      acceptedChildLifecycleHistory: 1,
      explicitHardeningRejections: 0,
      attachmentFreeOrNonReport: 0,
      opaqueRetryOrUnavailable: 0,
    });
    expect(diagnostics.throughput.byReporter).toEqual([
      expect.objectContaining({ label: "receiver.invalid", received: 2, parsed: 1 }),
    ]);
    expect(diagnostics.throughput.byDomain).toEqual([
      expect.objectContaining({
        label: "example.invalid",
        state: "observed",
        received: null,
        parsed: 1,
        deduped: null,
        failed: null,
        unknown: null,
      }),
      expect.objectContaining({
        label: "active-zero.invalid",
        state: "unknown",
        received: null,
        parsed: 0,
        deduped: null,
        failed: null,
        unknown: null,
      }),
      expect.objectContaining({
        label: "inactive.invalid",
        state: "expected-empty",
        received: null,
        parsed: 0,
        deduped: null,
        failed: null,
        unknown: null,
      }),
    ]);
    for (const row of diagnostics.throughput.byDomain) {
      expect(row.detail).not.toMatch(/per reporter/iu);
    }
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
