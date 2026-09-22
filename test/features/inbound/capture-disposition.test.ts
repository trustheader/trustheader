import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import {
  createInboundCaptureDispositionStore,
  type InboundCaptureDispositionCommand,
  type InboundCaptureDispositionDatabase,
  type InboundCaptureDispositionMutation,
} from "../../../src/features/inbound/capture-disposition";

describe("inbound capture disposition", () => {
  it("returns only the durable ledger for the newest expired activation", async () => {
    const database = dispositionDatabase([], {
      disposed_at: "2026-09-08T12:16:00.000Z",
      before_count: 2,
      deleted_count: 2,
      after_count: 0,
    });
    const store = createInboundCaptureDispositionStore(database);

    await expect(store.get("tenant-a", new Date("2026-09-08T12:16:00.000Z"))).resolves.toEqual({
      disposedAt: "2026-09-08T12:16:00.000Z",
      beforeCount: 2,
      deletedCount: 2,
      afterCount: 0,
    });
    const command = vi.mocked(database.first).mock.calls[0]?.[0];
    expect(command?.sql).toContain("ORDER BY expires_at DESC, id DESC");
    expect(command?.sql).toContain("expires_at <= ?");
    expect(command?.params).toEqual(["tenant-a", "2026-09-08T12:16:00.000Z"]);
  });

  it("records and deletes the exact newest expired capture cohort in one batch", async () => {
    const database = dispositionDatabase([
      { results: [{ state: "expired" }] },
      { changes: 1 },
      { changes: 1 },
      { changes: 2 },
      { changes: 1 },
      {
        changes: 0,
        results: [
          {
            disposed_at: "2026-09-08T12:16:00.000Z",
            before_count: 2,
            deleted_count: 2,
            after_count: 0,
          },
        ],
      },
    ]);
    const store = createInboundCaptureDispositionStore(database);

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).resolves.toEqual({
      state: "disposed",
      disposition: {
        disposedAt: "2026-09-08T12:16:00.000Z",
        beforeCount: 2,
        deletedCount: 2,
        afterCount: 0,
      },
    });

    const commands = vi.mocked(database.batch).mock.calls[0]?.[0] ?? [];
    expect(commands).toHaveLength(6);
    expect(commands[0]?.sql).toContain("AS state");
    expect(commands[0]?.sql).toContain("'active'");
    expect(commands[0]?.sql).toContain("'missing'");
    expect(commands[0]?.sql).toContain("'cohort-too-large'");
    expect(commands[1]?.sql).toContain("INSERT INTO inbound_capture_disposition");
    expect(commands[1]?.sql).toContain("ON CONFLICT (tenant_id, capture_window_id) DO NOTHING");
    expect(commands[2]?.sql).toContain("before_count");
    expect(commands[3]?.sql).toContain("DELETE FROM inbound_capture");
    expect(commands[3]?.sql).toContain("c.expires_at = w.expires_at");
    expect(commands[3]?.sql).toContain("c.captured_at >= w.opened_at");
    expect(commands[3]?.sql).toContain("c.captured_at < w.expires_at");
    expect(commands[4]?.sql).toContain("deleted_count = before_count");
    expect(commands[5]?.sql).toContain("SELECT d.disposed_at");
  });

  it.each([
    ["active", { state: "active" }],
    ["missing", { state: "missing" }],
    ["cohort-too-large", { state: "cohort-too-large" }],
  ] as const)("does not mutate when the newest window is %s", async (state, expected) => {
    const database = dispositionDatabase(transaction(state));
    const store = createInboundCaptureDispositionStore(database);

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).resolves.toEqual(expected);
  });

  it("returns the committed ledger after an idempotent retry", async () => {
    const database = dispositionDatabase([
      { results: [{ state: "expired" }] },
      { changes: 0 },
      { changes: 0 },
      { changes: 0 },
      { changes: 0 },
      {
        changes: 0,
        results: [
          {
            disposed_at: "2026-09-08T12:15:00.000Z",
            before_count: 2,
            deleted_count: 2,
            after_count: 0,
          },
        ],
      },
    ]);
    const store = createInboundCaptureDispositionStore(database);

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).resolves.toEqual({
      state: "disposed",
      disposition: {
        disposedAt: "2026-09-08T12:15:00.000Z",
        beforeCount: 2,
        deletedCount: 2,
        afterCount: 0,
      },
    });
  });

  it("propagates a batch failure without issuing an out-of-transaction read", async () => {
    const database = dispositionDatabase([]);
    vi.mocked(database.batch).mockRejectedValueOnce(new Error("transaction failed"));
    const store = createInboundCaptureDispositionStore(database);

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).rejects.toThrow("transaction failed");
    expect(database.first).not.toHaveBeenCalled();
  });

  it("atomically deletes only the latest expired tenant cohort and retains its count ledger", async () => {
    const sqlite = dispositionSqlite();
    insertWindow(sqlite, 1, "tenant-a", "2026-09-08T12:00:00.000Z", "2026-09-08T12:10:00.000Z");
    insertWindow(sqlite, 2, "tenant-a", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    insertWindow(sqlite, 3, "tenant-b", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:05:00.000Z", "2026-09-08T12:10:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:11:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:12:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-b", "2026-09-08T12:12:00.000Z", "2026-09-08T12:15:00.000Z");
    const store = createInboundCaptureDispositionStore(sqliteDatabase(sqlite));

    const disposed = await store.dispose({
      tenantId: "tenant-a",
      now: new Date("2026-09-08T12:16:00.000Z"),
    });
    expect(disposed).toMatchObject({
      state: "disposed",
      disposition: { beforeCount: 2, deletedCount: 2, afterCount: 0 },
    });
    await expect(
      store.get("tenant-a", new Date("2026-09-08T12:16:00.000Z")),
    ).resolves.toMatchObject({
      beforeCount: 2,
      deletedCount: 2,
      afterCount: 0,
    });
    expect(count(sqlite, "inbound_capture", "tenant-a")).toBe(1);
    expect(count(sqlite, "inbound_capture", "tenant-b")).toBe(1);
    expect(count(sqlite, "inbound_capture_disposition", "tenant-a")).toBe(1);
  });

  it("does not return an older disposition when the latest expired activation remains undisposed", async () => {
    const sqlite = dispositionSqlite();
    insertWindow(sqlite, 1, "tenant-a", "2026-09-08T12:00:00.000Z", "2026-09-08T12:10:00.000Z");
    insertWindow(sqlite, 2, "tenant-a", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    insertDisposition(sqlite, "tenant-a", 1, "2026-09-08T12:11:00.000Z", 1);
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:11:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:12:00.000Z", "2026-09-08T12:15:00.000Z");
    const store = createInboundCaptureDispositionStore(sqliteDatabase(sqlite));

    await expect(store.get("tenant-a", new Date("2026-09-08T12:16:00.000Z"))).resolves.toBeNull();
    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).resolves.toMatchObject({
      state: "disposed",
      disposition: { beforeCount: 2, deletedCount: 2, afterCount: 0 },
    });
    await expect(
      store.get("tenant-a", new Date("2026-09-08T12:16:00.000Z")),
    ).resolves.toMatchObject({ beforeCount: 2, deletedCount: 2, afterCount: 0 });
  });

  it("rolls back the deletion and temporary ledger when a transaction statement fails", async () => {
    const sqlite = dispositionSqlite();
    insertWindow(sqlite, 1, "tenant-a", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:12:00.000Z", "2026-09-08T12:15:00.000Z");
    sqlite.exec(`CREATE TRIGGER reject_capture_disposal
      BEFORE DELETE ON inbound_capture BEGIN SELECT RAISE(ABORT, 'capture deletion failed'); END;`);
    const store = createInboundCaptureDispositionStore(sqliteDatabase(sqlite));

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).rejects.toThrow("capture deletion failed");
    expect(count(sqlite, "inbound_capture", "tenant-a")).toBe(1);
    expect(count(sqlite, "inbound_capture_disposition", "tenant-a")).toBe(0);
  });

  it("returns one committed ledger to concurrent retries without deleting a second time", async () => {
    const sqlite = dispositionSqlite();
    insertWindow(sqlite, 1, "tenant-a", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    insertCapture(sqlite, "tenant-a", "2026-09-08T12:12:00.000Z", "2026-09-08T12:15:00.000Z");
    const store = createInboundCaptureDispositionStore(sqliteDatabase(sqlite));

    const outcomes = await Promise.all([
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ]);

    expect(outcomes).toEqual([
      {
        state: "disposed",
        disposition: expect.objectContaining({ beforeCount: 1, deletedCount: 1 }),
      },
      {
        state: "disposed",
        disposition: expect.objectContaining({ beforeCount: 1, deletedCount: 1 }),
      },
    ]);
    expect(count(sqlite, "inbound_capture", "tenant-a")).toBe(0);
    expect(count(sqlite, "inbound_capture_disposition", "tenant-a")).toBe(1);
  });

  it("rejects an oversized cohort before any capture or ledger mutation", async () => {
    const sqlite = dispositionSqlite();
    insertWindow(sqlite, 1, "tenant-a", "2026-09-08T12:10:00.000Z", "2026-09-08T12:15:00.000Z");
    for (let index = 0; index < 4_097; index += 1) {
      insertCapture(
        sqlite,
        "tenant-a",
        `2026-09-08T12:12:${String(index % 60).padStart(2, "0")}.000Z`,
        "2026-09-08T12:15:00.000Z",
      );
    }
    const store = createInboundCaptureDispositionStore(sqliteDatabase(sqlite));

    await expect(
      store.dispose({ tenantId: "tenant-a", now: new Date("2026-09-08T12:16:00.000Z") }),
    ).resolves.toEqual({ state: "cohort-too-large" });
    expect(count(sqlite, "inbound_capture", "tenant-a")).toBe(4_097);
    expect(count(sqlite, "inbound_capture_disposition", "tenant-a")).toBe(0);
  });
});

function dispositionDatabase(
  results: readonly InboundCaptureDispositionMutation[],
  first: Record<string, unknown> | null = null,
): InboundCaptureDispositionDatabase {
  const firstMock = vi.fn(async () => first);
  return {
    batch: vi.fn(async () => results),
    first: firstMock as unknown as InboundCaptureDispositionDatabase["first"],
  };
}

function transaction(
  state: "active" | "missing" | "cohort-too-large",
): readonly InboundCaptureDispositionMutation[] {
  return [{ results: [{ state }] }, {}, {}, {}, {}, {}];
}

function dispositionSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE inbound_capture_window (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      retired_at TEXT
    );
    CREATE UNIQUE INDEX inbound_capture_window_tenant_id
      ON inbound_capture_window (tenant_id, id);
    CREATE TABLE inbound_capture (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE inbound_capture_disposition (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      capture_window_id INTEGER NOT NULL,
      disposed_at TEXT NOT NULL,
      before_count INTEGER NOT NULL CHECK (before_count >= 0),
      deleted_count INTEGER NOT NULL CHECK (deleted_count >= 0),
      after_count INTEGER NOT NULL CHECK (after_count IN (-1, 0)),
      UNIQUE (tenant_id, capture_window_id),
      FOREIGN KEY (tenant_id, capture_window_id)
        REFERENCES inbound_capture_window (tenant_id, id) ON DELETE CASCADE
    );
  `);
  return sqlite;
}

function sqliteDatabase(sqlite: DatabaseSync): InboundCaptureDispositionDatabase {
  return {
    async first<T>(command: InboundCaptureDispositionCommand): Promise<T | null> {
      return (
        (sqlite.prepare(command.sql).get(...sqlValues(command.params)) as T | undefined) ?? null
      );
    },
    async batch(commands) {
      sqlite.exec("BEGIN");
      try {
        const results = commands.map((command) => ({
          results: sqlite.prepare(command.sql).all(...sqlValues(command.params)),
        }));
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function insertWindow(
  sqlite: DatabaseSync,
  id: number,
  tenantId: string,
  openedAt: string,
  expiresAt: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO inbound_capture_window (id, tenant_id, opened_at, expires_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(id, tenantId, openedAt, expiresAt);
}

function insertCapture(
  sqlite: DatabaseSync,
  tenantId: string,
  capturedAt: string,
  expiresAt: string,
): void {
  sqlite
    .prepare(`INSERT INTO inbound_capture (tenant_id, captured_at, expires_at) VALUES (?, ?, ?)`)
    .run(tenantId, capturedAt, expiresAt);
}

function insertDisposition(
  sqlite: DatabaseSync,
  tenantId: string,
  captureWindowId: number,
  disposedAt: string,
  count: number,
): void {
  sqlite
    .prepare(
      `INSERT INTO inbound_capture_disposition (
        tenant_id, capture_window_id, disposed_at, before_count, deleted_count, after_count
      ) VALUES (?, ?, ?, ?, ?, 0)`,
    )
    .run(tenantId, captureWindowId, disposedAt, count, count);
}

function count(
  sqlite: DatabaseSync,
  table: "inbound_capture" | "inbound_capture_disposition",
  tenantId: string,
): number {
  return (
    sqlite.prepare(`SELECT count(*) AS count FROM ${table} WHERE tenant_id = ?`).get(tenantId) as {
      count: number;
    }
  ).count;
}

function sqlValues(values: readonly unknown[]): SQLInputValue[] {
  return values as SQLInputValue[];
}
