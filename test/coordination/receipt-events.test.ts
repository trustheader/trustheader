import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { IngestMessage } from "../../src/shared/types";
import { createD1ReceiptEventDatabase } from "../../src/storage/receipt-events";
import { expireReceiptEvents } from "../../src/workers/processor";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => applyD1Migrations(database(), env.TEST_MIGRATIONS));

describe("receipt event storage", () => {
  it("records once before outcomes and keeps dependency failure distinct from dead letter", async () => {
    const tenantId = "tenant-receipt-event";
    await database()
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Receipt event tenant", "2026-08-01T00:00:00.000Z")
      .run();
    const store = createD1ReceiptEventDatabase(database());
    const message = ingestMessage(tenantId);

    await store.recordReceived(message);
    await store.recordReceived(message);
    await store.recordExternalDependencyFailure(message, "r2", "2026-08-01T00:01:00.000Z");
    await store.recordDeadLetter(message, "2026-08-01T00:02:00.000Z");

    const row = await database()
      .prepare(
        `SELECT reporter_domain, ingest_origin, external_dependency,
                external_dependency_failed_at, dead_lettered_at
       FROM ingest_receipt_event WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .first();
    expect(row).toEqual({
      reporter_domain: "receiver.invalid",
      ingest_origin: "smtp",
      external_dependency: "r2",
      external_dependency_failed_at: "2026-08-01T00:01:00.000Z",
      dead_lettered_at: "2026-08-01T00:02:00.000Z",
    });
  });

  it("does not mark hostile rejected input parsed and bounds retention", async () => {
    const tenantId = "tenant-receipt-hostile";
    await database()
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Hostile receipt tenant", "2026-01-01T00:00:00.000Z")
      .run();
    const store = createD1ReceiptEventDatabase(database());
    const message = ingestMessage(tenantId, "archive/hostile-entity");
    await store.recordReceived(message);
    await store.recordParsedIfStored(message, "2026-01-01T00:01:00.000Z");

    expect(
      await database()
        .prepare("SELECT parsed_at FROM ingest_receipt_event WHERE tenant_id = ?")
        .bind(tenantId)
        .first(),
    ).toEqual({ parsed_at: null });
    await expect(store.deleteBefore("2026-02-01T00:00:00.000Z")).resolves.toBeGreaterThanOrEqual(1);
    expect(
      await database()
        .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
        .bind(tenantId)
        .first(),
    ).toEqual({ count: 0 });
  });

  it("expires only events older than the exact 90-day boundary and is idempotent", async () => {
    const tenantId = "tenant-receipt-retention-boundary";
    await database()
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Receipt retention tenant", "2025-12-31T00:00:00.000Z")
      .run();
    const store = createD1ReceiptEventDatabase(database());
    await store.recordReceived(
      ingestMessage(tenantId, "archive/receipt-before-boundary", "2025-12-31T23:59:59.999Z"),
    );
    await store.recordReceived(
      ingestMessage(tenantId, "archive/receipt-at-boundary", "2026-01-01T00:00:00.000Z"),
    );

    await expect(
      expireReceiptEvents(database(), new Date("2026-04-01T00:00:00.000Z")),
    ).resolves.toBe(1);
    await expect(
      expireReceiptEvents(database(), new Date("2026-04-01T00:00:00.000Z")),
    ).resolves.toBe(0);
    expect(
      await database()
        .prepare(
          `SELECT COUNT(*) AS count, MIN(received_at) AS oldest
           FROM ingest_receipt_event WHERE tenant_id = ?`,
        )
        .bind(tenantId)
        .first(),
    ).toEqual({ count: 1, oldest: "2026-01-01T00:00:00.000Z" });
  });

  it("leaves expired non-report lifecycles for the bounded archive retention pass", async () => {
    const tenantId = "tenant-resolved-archive-retention";
    await database()
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Resolved archive tenant", "2025-12-31T00:00:00.000Z")
      .run();
    const message = ingestMessage(
      tenantId,
      "raw/unknown/2026-01-01/non-report.eml",
      "2026-01-01T00:00:00.000Z",
    );
    const store = createD1ReceiptEventDatabase(database());
    await store.recordReceived(message);
    await database()
      .prepare(
        `INSERT INTO ingest_triage (
          tenant_id, r2_key, kind, report_type_hint, detected_report_type,
          attachment_index, envelope_from, envelope_to, received_at, raw_size,
          sha256, error_code, error_detail, attempt_count, reprocess_status,
          first_seen_at, last_seen_at
        ) VALUES (?, ?, 'unknown', 'unknown', 'unknown', 0, ?, ?, ?, 1,
          'synthetic-digest', 'unclassified-payload', 'synthetic non-report', 1,
          'pending', ?, ?)`,
      )
      .bind(
        tenantId,
        message.r2Key,
        message.envelopeFrom,
        message.envelopeTo,
        message.receivedAt,
        message.receivedAt,
        message.receivedAt,
      )
      .run();

    await store.deleteBefore("2026-04-01T00:00:00.000Z");
    expect(
      await database()
        .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
        .bind(tenantId)
        .first(),
    ).toEqual({ count: 1 });
  });
});

function ingestMessage(
  tenantId: string,
  r2Key = "archive/receipt",
  receivedAt = "2026-01-01T00:00:00.000Z",
): IngestMessage {
  return {
    tenantId,
    r2Key,
    reportTypeHint: "unknown",
    envelopeFrom: "private-local-part@receiver.invalid",
    envelopeTo: "reports@example.invalid",
    messageId: null,
    receivedAt,
    rawSize: 1,
    sha256: "synthetic-digest",
    ingestOrigin: "smtp",
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}

function database(): D1Database {
  return required(env.DB);
}
