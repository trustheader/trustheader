import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  INBOUND_DISCARD_METRIC_MAX_BYTES,
  recordInboundDiscardFailOpen,
} from "../../../src/ingest/inbound/discard-counter";
import type {
  InboundExtractionCounterReservation,
  InboundExtractionCounterStateStub,
} from "../../../src/ingest/inbound/extraction-counter-state";

const bucketStart = "2026-09-08T12:34:00.000Z";
const tenantId = "tenant-shape";

describe("inbound discarded-byte counter", () => {
  it("does not prepare D1 when the shared reservation is denied", async () => {
    const prepare = vi.fn();
    const state = stateReturning({ reserved: false, bucketStart });

    await expect(
      recordInboundDiscardFailOpen({
        database: { prepare } as unknown as D1Database,
        state,
        tenantId,
        reason: "extracted",
        discardedBytes: 64 * 1024,
      }),
    ).resolves.toBe("capacity-exhausted");

    expect(state.reserve).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("uses one D1 attempt after a reservation and never retries uncertainty", async () => {
    const run = vi.fn(async () => {
      throw new Error("D1 unavailable");
    });
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const state = stateReturning({ reserved: true, bucketStart });

    await expect(
      recordInboundDiscardFailOpen({
        database: { prepare } as unknown as D1Database,
        state,
        tenantId,
        reason: "extracted",
        discardedBytes: 64 * 1024,
      }),
    ).resolves.toBe("failed");

    expect(state.reserve).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("returns timed-out at 1000ms and handles a late reservation rejection", async () => {
    vi.useFakeTimers();
    let rejectReservation: ((reason?: unknown) => void) | undefined;
    const state: InboundExtractionCounterStateStub = {
      reserve: vi.fn(
        () =>
          new Promise<InboundExtractionCounterReservation>((_, reject) => {
            rejectReservation = reject;
          }),
      ),
    };
    const pending = recordInboundDiscardFailOpen({
      database: { prepare: vi.fn() } as unknown as D1Database,
      state,
      tenantId,
      reason: "extracted",
      discardedBytes: 64 * 1024,
    });

    try {
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toBe("timed-out");
      rejectReservation?.(new Error("late reservation failure"));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes exact numeric sum, max, and one count in each volume bin", async () => {
    const sqlite = metricDatabase();
    try {
      const database = sqliteDatabase(sqlite);
      const values = [
        32 * 1024,
        128 * 1024,
        512 * 1024,
        2 * 1024 * 1024,
        6 * 1024 * 1024,
        8 * 1024 * 1024,
      ];
      const state = stateReturning({ reserved: true, bucketStart });

      for (const discardedBytes of values) {
        await expect(
          recordInboundDiscardFailOpen({
            database,
            state,
            tenantId,
            reason: "extracted",
            discardedBytes,
          }),
        ).resolves.toBe("recorded");
      }

      expect(
        sqlite
          .prepare(
            `SELECT message_count, discarded_byte_sum, discarded_byte_max,
                    under_64k_count, under_256k_count, under_1m_count,
                    under_4m_count, under_8m_count, at_or_over_8m_count
               FROM inbound_extraction_discard_bucket
              WHERE tenant_id = ? AND bucket_start = ? AND reason = ?`,
          )
          .get(tenantId, bucketStart, "extracted"),
      ).toEqual({
        message_count: values.length,
        discarded_byte_sum: values.reduce((sum, value) => sum + value, 0),
        discarded_byte_max: 8 * 1024 * 1024,
        under_64k_count: 1,
        under_256k_count: 1,
        under_1m_count: 1,
        under_4m_count: 1,
        under_8m_count: 1,
        at_or_over_8m_count: 1,
      });
      expect(state.reserve).toHaveBeenCalledTimes(values.length);
    } finally {
      sqlite.close();
    }
  });

  it("keeps the old rejection rows and admits only the new closed reason", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      sqlite.exec(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-shape', 'Synthetic tenant', '2026-09-08T00:00:00.000Z')",
      );
      sqlite.exec(readFileSync("migrations/0077_inbound_extraction_rejection_bucket.sql", "utf8"));
      sqlite
        .prepare(
          `INSERT INTO inbound_extraction_rejection_bucket
             (tenant_id, bucket_start, reason, rejection_count)
           VALUES (?, ?, ?, ?)`,
        )
        .run(tenantId, bucketStart, "inbound-header-bytes-exceeded", 2);
      sqlite.exec(readFileSync("migrations/0082_inbound_discard_metrics.sql", "utf8"));

      expect(
        sqlite
          .prepare(
            "SELECT tenant_id, bucket_start, reason, rejection_count FROM inbound_extraction_rejection_bucket",
          )
          .all(),
      ).toEqual([
        {
          tenant_id: tenantId,
          bucket_start: bucketStart,
          reason: "inbound-header-bytes-exceeded",
          rejection_count: 2,
        },
      ]);
      sqlite
        .prepare(
          `INSERT INTO inbound_extraction_rejection_bucket
             (tenant_id, bucket_start, reason, rejection_count)
           VALUES (?, ?, ?, ?)`,
        )
        .run(tenantId, bucketStart, "inbound-discard-bytes-exceeded", 1);
      sqlite
        .prepare(
          `INSERT INTO inbound_extraction_discard_bucket (
             tenant_id, bucket_start, reason, message_count,
             discarded_byte_sum, discarded_byte_max,
             under_64k_count, under_256k_count, under_1m_count,
             under_4m_count, under_8m_count, at_or_over_8m_count
           ) VALUES (?, ?, ?, 1, 1, 1, 1, 0, 0, 0, 0, 0)`,
        )
        .run(tenantId, bucketStart, "inbound-discard-bytes-exceeded");
      expect(
        sqlite
          .prepare(
            "SELECT reason, message_count, discarded_byte_sum, discarded_byte_max FROM inbound_extraction_discard_bucket WHERE reason = ?",
          )
          .get("inbound-discard-bytes-exceeded"),
      ).toEqual({
        reason: "inbound-discard-bytes-exceeded",
        message_count: 1,
        discarded_byte_sum: 1,
        discarded_byte_max: 1,
      });

      expect(() =>
        sqlite
          .prepare(
            `INSERT INTO inbound_extraction_rejection_bucket
               (tenant_id, bucket_start, reason, rejection_count)
             VALUES (?, ?, ?, ?)`,
          )
          .run(tenantId, "2026-09-08T12:35:00.000Z", "not-a-source-reason", 1),
      ).toThrow();
      expect(() =>
        sqlite
          .prepare(
            `INSERT INTO inbound_extraction_rejection_bucket
               (tenant_id, bucket_start, reason, rejection_count)
             VALUES (?, ?, ?, ?)`,
          )
          .run(tenantId, "2026-09-08T12:35:00.000Z", "inbound-header-bytes-exceeded", 61),
      ).toThrow();
      expect(() =>
        sqlite
          .prepare(
            `INSERT INTO inbound_extraction_discard_bucket (
               tenant_id, bucket_start, reason, message_count,
               discarded_byte_sum, discarded_byte_max,
               under_64k_count, under_256k_count, under_1m_count,
               under_4m_count, under_8m_count, at_or_over_8m_count
             ) VALUES (?, ?, ?, 61, 1, 1, 61, 0, 0, 0, 0, 0)`,
          )
          .run(tenantId, "2026-09-08T12:35:00.000Z", "extracted"),
      ).toThrow();
    } finally {
      sqlite.close();
    }
  });

  it("fails open before D1 for invalid inputs or a malformed reservation bucket", async () => {
    const prepare = vi.fn();
    const state = stateReturning({ reserved: true, bucketStart });
    const invalidBucketState = stateReturning({ reserved: true, bucketStart: "not-a-bucket" });
    const database = { prepare } as unknown as D1Database;
    const base = { database, state, tenantId, reason: "extracted" as const };

    await expect(
      recordInboundDiscardFailOpen({ ...base, reason: "not-a-reason" as never, discardedBytes: 1 }),
    ).resolves.toBe("failed");
    await expect(recordInboundDiscardFailOpen({ ...base, discardedBytes: 0 })).resolves.toBe(
      "failed",
    );
    await expect(
      recordInboundDiscardFailOpen({
        ...base,
        discardedBytes: INBOUND_DISCARD_METRIC_MAX_BYTES + 1,
      }),
    ).resolves.toBe("failed");
    await expect(
      recordInboundDiscardFailOpen({
        ...base,
        state: invalidBucketState,
        discardedBytes: 1,
      }),
    ).resolves.toBe("failed");

    expect(state.reserve).not.toHaveBeenCalled();
    expect(invalidBucketState.reserve).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
  });
});

function stateReturning(reservation: InboundExtractionCounterReservation) {
  return { reserve: vi.fn(async () => reservation) };
}

function metricDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Synthetic tenant", "2026-09-08T00:00:00.000Z");
  sqlite.exec(readFileSync("migrations/0077_inbound_extraction_rejection_bucket.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0082_inbound_discard_metrics.sql", "utf8"));
  return sqlite;
}

function sqliteDatabase(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let values: SQLInputValue[] = [];
      const statement = {
        bind(...bound: unknown[]) {
          values = bound as SQLInputValue[];
          return statement;
        },
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...values));
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}
