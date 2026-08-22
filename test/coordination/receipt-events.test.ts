import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { createD1ReceiptEventDatabase } from "../../src/storage/receipt-events";
import type { IngestMessage } from "../../src/shared/types";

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
        `SELECT reporter_domain, external_dependency, external_dependency_failed_at, dead_lettered_at
       FROM ingest_receipt_event WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .first();
    expect(row).toEqual({
      reporter_domain: "receiver.invalid",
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
});

function ingestMessage(tenantId: string, r2Key = "archive/receipt"): IngestMessage {
  return {
    tenantId,
    r2Key,
    reportTypeHint: "unknown",
    envelopeFrom: "private-local-part@receiver.invalid",
    envelopeTo: "reports@example.invalid",
    messageId: null,
    receivedAt: "2026-01-01T00:00:00.000Z",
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
