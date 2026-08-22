import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1DiagnosticsRepository } from "../../src/features/diagnostics";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  await applyD1Migrations(required(env.DB), env.TEST_MIGRATIONS);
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
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(tenantId, "example.invalid", "2026-07-01T00:00:00.000Z", "central", "token", 0)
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
          "archive/received-parsed",
          "receiver.invalid",
          "2026-08-01T00:00:00.000Z",
          "2026-08-01T00:01:00.000Z",
          null,
          null,
        ],
        [
          "archive/received-external",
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
               external_dependency_failed_at, external_dependency)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(tenantId, key, reporter, receivedAt, parsedAt, failedAt, dependency),
      ),
    );

    const diagnostics = await createD1DiagnosticsRepository(required(env.DB)).load(tenantId, {
      previousFrom: "2026-06-20T12:00:00.000Z",
      from: "2026-07-20T12:00:00.000Z",
      to: "2026-08-19T12:00:00.000Z",
    });

    expect(diagnostics.totals).toEqual({
      received: 2,
      parsed: 1,
      parsedRate: 50,
      deduped: 1,
      failed: 2,
      previousFailed: 0,
      unknown: 1,
    });
    expect(diagnostics.failureCategories).toEqual({
      malformed: 1,
      internal: 1,
      externalDependency: 1,
    });
    expect(diagnostics.throughput).toEqual({
      byReporter: [expect.objectContaining({ label: "receiver.invalid", received: 2, parsed: 1 })],
      byDomain: [
        expect.objectContaining({
          label: "example.invalid",
          state: "expected-empty",
          received: null,
          parsed: 0,
        }),
      ],
    });
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
