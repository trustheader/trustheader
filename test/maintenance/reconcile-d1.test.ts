import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";

import { createD1RetainedReconciliationStore } from "../../src/maintenance/reconcile/d1";
import { reconcileRetainedBatch } from "../../src/maintenance/reconcile/retained";

const R2_KEY = "raw/unknown/2026-08-23/01SYNTHETIC.eml";
const TLS_R2_KEY = "raw/unknown/2026-08-23/01SYNTHETIC.json";
const RECEIVED_AT = "2026-08-23T00:00:00.000Z";
const SCREENED_AT = "2026-08-23T01:00:00.000Z";

describe("applied D1 retained reconciliation store", () => {
  let sqlite: DatabaseSync;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE ingest_triage (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        report_type_hint TEXT NOT NULL,
        detected_report_type TEXT,
        attachment_index INTEGER NOT NULL,
        envelope_from TEXT NOT NULL,
        envelope_to TEXT NOT NULL,
        message_id TEXT,
        received_at TEXT NOT NULL,
        raw_size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        error_code TEXT NOT NULL,
        reprocess_status TEXT NOT NULL,
        first_seen_at TEXT,
        resolved_at TEXT,
        reconciliation_screened_at TEXT,
        reconciliation_target_type TEXT
      );
      CREATE TABLE ingest_receipt_event (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        reporter_domain TEXT NOT NULL,
        received_at TEXT NOT NULL,
        parsed_at TEXT,
        diagnostics_provenance_category TEXT NOT NULL DEFAULT 'unavailable',
        ingest_origin TEXT NOT NULL DEFAULT 'unknown',
        UNIQUE (tenant_id, r2_key)
      );
      CREATE TABLE report (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        r2_key TEXT NOT NULL
      );
      CREATE TABLE failure_report_purge_tombstone (
        tenant_id TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        PRIMARY KEY (tenant_id, r2_key)
      );
    `);
  });

  it("scrubs every owned payload row before shared access and leaves an identical foreign key untouched", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message");
    seedTriage(sqlite, 12, "tenant-a", 1, "second-local", "second-message");
    seedTriage(sqlite, 21, "tenant-b", 0, "foreign-local", "foreign-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));

    const reference = await store.ownership.resolveOwnedUnresolved({
      tenantId: "tenant-a",
      triageId: 11,
    });

    expect(reference?.message).toMatchObject({
      tenantId: "tenant-a",
      r2Key: R2_KEY,
      envelopeFrom: "sender.example",
      envelopeTo: "receiver.example",
      messageId: null,
    });
    expect(
      sqlite
        .prepare(
          `SELECT id, envelope_from, envelope_to, message_id
           FROM ingest_triage WHERE tenant_id = 'tenant-a' ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 11,
        envelope_from: "sender.example",
        envelope_to: "receiver.example",
        message_id: null,
      },
      {
        id: 12,
        envelope_from: "sender.example",
        envelope_to: "receiver.example",
        message_id: null,
      },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT envelope_from, envelope_to, message_id
           FROM ingest_triage WHERE tenant_id = 'tenant-b'`,
        )
        .get(),
    ).toEqual({
      envelope_from: "foreign-local@sender.example",
      envelope_to: "foreign-local@receiver.example",
      message_id: "<foreign-message@private.example>",
    });
  });

  it("accepts a tenant-owned retained TLS JSON key before shared archive access", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message", TLS_R2_KEY);
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));

    const reference = await store.ownership.resolveOwnedUnresolved({
      tenantId: "tenant-a",
      triageId: 11,
    });

    expect(reference?.message.r2Key).toBe(TLS_R2_KEY);
  });

  it("resolves target rows, screens non-target siblings, and preserves unavailable provenance", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message");
    seedTriage(sqlite, 12, "tenant-a", 1, "second-local", "second-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));
    const candidate = { tenantId: "tenant-a", triageId: 11 } as const;
    const reference = await store.ownership.resolveOwnedUnresolved(candidate);
    expect(reference).not.toBeNull();
    if (reference === null) return;

    await store.receipts.upsertPreservingFirst(reference.message, "unavailable", SCREENED_AT);
    await store.screening.recordResolved(
      candidate,
      reference.message,
      { targetType: "tlsrpt", attachmentIndexes: [1] },
      SCREENED_AT,
    );

    expect(
      sqlite
        .prepare(
          "SELECT diagnostics_provenance_category FROM ingest_receipt_event WHERE tenant_id = 'tenant-a'",
        )
        .get(),
    ).toEqual({ diagnostics_provenance_category: "unavailable" });
    expect(
      sqlite
        .prepare(
          `SELECT id, reprocess_status, resolved_at,
             reconciliation_screened_at, reconciliation_target_type
           FROM ingest_triage WHERE tenant_id = 'tenant-a' ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 11,
        reprocess_status: "pending",
        resolved_at: null,
        reconciliation_screened_at: SCREENED_AT,
        reconciliation_target_type: null,
      },
      {
        id: 12,
        reprocess_status: "resolved",
        resolved_at: SCREENED_AT,
        reconciliation_screened_at: SCREENED_AT,
        reconciliation_target_type: "tlsrpt",
      },
    ]);
    expect(await store.listCandidates(100)).toEqual([]);
  });

  it("makes a non-target or permanent rejection terminal", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));
    const reference = await store.ownership.resolveOwnedUnresolved({
      tenantId: "tenant-a",
      triageId: 11,
    });
    expect(reference).not.toBeNull();
    if (reference === null) return;

    await store.recordScreening(reference.message, null, SCREENED_AT);

    expect(await store.listCandidates(100)).toEqual([]);
  });

  it("keeps a transient production failure eligible for a later batch", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));
    const candidate = { tenantId: "tenant-a", triageId: 11 } as const;

    const summary = await reconcileRetainedBatch(
      [candidate],
      {
        ownership: store.ownership,
        receipts: store.receipts,
        screening: store.screening,
        processor: { process: () => Promise.reject(new Error("transient")) },
        now: () => new Date(SCREENED_AT),
      },
      { maxItems: 1 },
    );

    expect(summary.failed).toBe(1);
    expect(await store.listCandidates(100)).toContainEqual(candidate);
  });

  it("treats a successfully classified owned payload as resolved without selecting a sibling again", async () => {
    seedTriage(sqlite, 11, "tenant-a", 0, "first-local", "first-message");
    seedTriage(sqlite, 12, "tenant-a", 1, "second-local", "second-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));
    const candidate = { tenantId: "tenant-a", triageId: 11 } as const;

    const summary = await reconcileRetainedBatch(
      [candidate],
      {
        ownership: store.ownership,
        receipts: store.receipts,
        screening: store.screening,
        processor: {
          process: () => Promise.resolve({ targetType: "tlsrpt" as const, attachmentIndexes: [1] }),
        },
        now: () => new Date(SCREENED_AT),
      },
      { maxItems: 1 },
    );

    expect(summary.resolved).toBe(1);
    expect(summary.unresolved).toBe(0);
    expect(await store.listCandidates(100)).toEqual([]);
  });

  it("screens a historical sibling when the accepted target had no stale triage row", async () => {
    seedTriage(sqlite, 11, "tenant-a", 1, "first-local", "first-message");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));
    const candidate = { tenantId: "tenant-a", triageId: 11 } as const;
    const reference = await store.ownership.resolveOwnedUnresolved(candidate);
    expect(reference).not.toBeNull();
    if (reference === null) return;

    await store.screening.recordResolved(
      candidate,
      reference.message,
      { targetType: "dmarc-failure", attachmentIndexes: [0] },
      SCREENED_AT,
    );
    expect(
      sqlite
        .prepare(
          `SELECT reconciliation_screened_at, reconciliation_target_type
           FROM ingest_triage WHERE id = 11`,
        )
        .get(),
    ).toEqual({ reconciliation_screened_at: SCREENED_AT, reconciliation_target_type: null });
    expect(await store.listCandidates(100)).toEqual([]);
  });

  it.each([
    ["unmonitored", "pending", null],
    ["duplicate", "resolved", RECEIVED_AT],
  ] as const)(
    "repairs a screened failure target from trusted %s production evidence",
    async (kind, reprocessStatus, resolvedAt) => {
      seedTriage(sqlite, 11, "tenant-a", 1, "first-local", "first-message");
      seedFailureEvidence(sqlite, 12, kind, reprocessStatus, resolvedAt);
      sqlite
        .prepare("UPDATE ingest_triage SET reconciliation_screened_at = ? WHERE id = 11")
        .run(SCREENED_AT);
      seedReceipt(sqlite, "tenant-a", R2_KEY);
      const store = createD1RetainedReconciliationStore(d1Database(sqlite));

      await expect(store.repairScreenedFailureEvidence(10, SCREENED_AT)).resolves.toBe(1);

      expect(
        sqlite
          .prepare(
            `SELECT id, reprocess_status, resolved_at,
               reconciliation_screened_at, reconciliation_target_type
             FROM ingest_triage WHERE tenant_id = 'tenant-a' ORDER BY id`,
          )
          .all(),
      ).toEqual([
        {
          id: 11,
          reprocess_status: "resolved",
          resolved_at: SCREENED_AT,
          reconciliation_screened_at: SCREENED_AT,
          reconciliation_target_type: "dmarc-failure",
        },
        {
          id: 12,
          reprocess_status: reprocessStatus,
          resolved_at: resolvedAt,
          reconciliation_screened_at: null,
          reconciliation_target_type: null,
        },
      ]);
      await expect(store.repairScreenedFailureEvidence(10, SCREENED_AT)).resolves.toBe(0);
    },
  );

  it("normalizes equivalent SQLite and ISO timestamps before trusting evidence", async () => {
    seedTriage(sqlite, 11, "tenant-a", 1, "first-local", "first-message");
    seedFailureEvidence(sqlite, 12, "unmonitored", "pending", null);
    sqlite
      .prepare("UPDATE ingest_triage SET reconciliation_screened_at = ? WHERE id = 11")
      .run(SCREENED_AT);
    sqlite
      .prepare("UPDATE ingest_triage SET first_seen_at = ? WHERE id = 12")
      .run("2026-08-23 01:00:00");
    seedReceipt(sqlite, "tenant-a", R2_KEY);
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));

    await expect(store.repairScreenedFailureEvidence(10, SCREENED_AT)).resolves.toBe(1);
  });

  it("requires a receipt and refuses purged or untrusted failure evidence", async () => {
    const cases = [
      { id: 11, key: "raw/unknown/2026-08-23/01NO-RECEIPT.eml" },
      { id: 21, key: "raw/unknown/2026-08-23/02PURGED.eml" },
      { id: 31, key: "raw/unknown/2026-08-23/03UNTRUSTED.eml" },
      { id: 41, key: "raw/unknown/2026-08-23/04LATE-EVIDENCE.eml" },
    ] as const;
    for (const { id, key } of cases) {
      seedTriage(sqlite, id, "tenant-a", 1, "local", `message-${String(id)}`, key);
      seedFailureEvidence(sqlite, id + 1, "unmonitored", "pending", null, key);
      sqlite
        .prepare("UPDATE ingest_triage SET reconciliation_screened_at = ? WHERE id = ?")
        .run(SCREENED_AT, id);
    }
    seedReceipt(sqlite, "tenant-a", cases[1].key);
    seedReceipt(sqlite, "tenant-a", cases[2].key);
    seedReceipt(sqlite, "tenant-a", cases[3].key);
    sqlite
      .prepare("INSERT INTO failure_report_purge_tombstone VALUES ('tenant-a', ?)")
      .run(cases[1].key);
    sqlite.prepare("UPDATE ingest_triage SET error_code = 'different-outcome' WHERE id = 32").run();
    sqlite
      .prepare("UPDATE ingest_triage SET first_seen_at = ? WHERE id = 42")
      .run("2026-08-23T02:00:00.000Z");
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));

    await expect(store.repairScreenedFailureEvidence(10, SCREENED_AT)).resolves.toBe(0);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM ingest_triage WHERE reconciliation_target_type IS NOT NULL",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it("bounds terminal-evidence repairs by payload identity", async () => {
    const keys = [
      "raw/unknown/2026-08-23/01BOUNDED.eml",
      "raw/unknown/2026-08-23/02BOUNDED.eml",
    ] as const;
    for (const [offset, key] of keys.entries()) {
      const id = offset * 10 + 11;
      seedTriage(sqlite, id, "tenant-a", 1, "local", `message-${String(id)}`, key);
      seedFailureEvidence(sqlite, id + 1, "unmonitored", "pending", null, key);
      sqlite
        .prepare("UPDATE ingest_triage SET reconciliation_screened_at = ? WHERE id = ?")
        .run(SCREENED_AT, id);
      seedReceipt(sqlite, "tenant-a", key);
    }
    const store = createD1RetainedReconciliationStore(d1Database(sqlite));

    await expect(store.repairScreenedFailureEvidence(1, SCREENED_AT)).resolves.toBe(1);
    expect(
      sqlite
        .prepare(
          `SELECT r2_key FROM ingest_triage
           WHERE reconciliation_target_type = 'dmarc-failure'`,
        )
        .all(),
    ).toEqual([{ r2_key: keys[0] }]);
    await expect(store.repairScreenedFailureEvidence(1, SCREENED_AT)).resolves.toBe(1);
    await expect(store.repairScreenedFailureEvidence(1, SCREENED_AT)).resolves.toBe(0);
  });
});

function seedTriage(
  sqlite: DatabaseSync,
  id: number,
  tenantId: string,
  attachmentIndex: number,
  localPart: string,
  messageMarker: string,
  r2Key = R2_KEY,
): void {
  sqlite
    .prepare(
      `INSERT INTO ingest_triage (
         id, tenant_id, r2_key, kind, report_type_hint, attachment_index,
         envelope_from, envelope_to,
         message_id, received_at, raw_size, sha256, error_code, reprocess_status
       ) VALUES (?, ?, ?, 'unknown', 'unknown', ?, ?, ?, ?, ?, 1024, ?,
         'unclassified-payload', 'pending')`,
    )
    .run(
      id,
      tenantId,
      r2Key,
      attachmentIndex,
      `${localPart}@sender.example`,
      `${localPart}@receiver.example`,
      `<${messageMarker}@private.example>`,
      RECEIVED_AT,
      "a".repeat(64),
    );
}

function seedFailureEvidence(
  sqlite: DatabaseSync,
  id: number,
  kind: "unmonitored" | "duplicate",
  reprocessStatus: "pending" | "resolved",
  resolvedAt: string | null,
  r2Key = R2_KEY,
): void {
  sqlite
    .prepare(
      `INSERT INTO ingest_triage (
         id, tenant_id, r2_key, kind, report_type_hint, detected_report_type,
         attachment_index, envelope_from, envelope_to, message_id, received_at,
         raw_size, sha256, error_code, reprocess_status, first_seen_at, resolved_at
       ) VALUES (?, 'tenant-a', ?, ?, 'unknown', 'dmarc-failure', 0,
         'sender.example', 'receiver.example', NULL, ?, 1024, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      r2Key,
      kind,
      RECEIVED_AT,
      "b".repeat(64),
      kind === "duplicate" ? "duplicate-report" : "unmonitored-domain",
      reprocessStatus,
      RECEIVED_AT,
      resolvedAt,
    );
}

function seedReceipt(sqlite: DatabaseSync, tenantId: string, r2Key: string): void {
  sqlite
    .prepare(
      `INSERT INTO ingest_receipt_event (
         tenant_id, r2_key, reporter_domain, received_at
       ) VALUES (?, ?, 'sender.example', ?)`,
    )
    .run(tenantId, r2Key, RECEIVED_AT);
}

function d1Database(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let bindings: readonly SQLInputValue[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values as readonly SQLInputValue[];
          return statement;
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...bindings) as T | undefined) ?? null;
        },
        async all<T>() {
          return result(sqlite.prepare(sql).all(...bindings) as T[]);
        },
        async run() {
          const output = sqlite.prepare(sql).run(...bindings);
          return result([], Number(output.changes));
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function result<T>(results: T[], changes = 0) {
  return {
    success: true,
    results,
    meta: {
      changes,
      changed_db: changes > 0,
      duration: 0,
      last_row_id: 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0,
    },
  };
}
