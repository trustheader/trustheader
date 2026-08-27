import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  createD1ScheduledExportRepository,
  type ExportPersistenceDatabase,
} from "../../../src/features/exports/persistence";
import type { ExportArtifactDescriptor, ExportSchedule } from "../../../src/features/exports/types";

const repositoryRoot = join(import.meta.dirname, "..", "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");
const period = {
  key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
  start: "2026-08-01T00:00:00.000Z",
  end: "2026-08-02T00:00:00.000Z",
} as const;

describe("scheduled export persistence against the applied schema", () => {
  it("persists a rebased completed boundary with a schedule time move", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const current: ExportSchedule = {
        ...schedule("default"),
        cadence: { unit: "day", interval: 1, atUtc: "03:17" },
        anchorAt: "2026-08-01T03:17:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T03:17:00.000Z",
      };
      await repository.createSchedule("default", current);
      const replacement: ExportSchedule = {
        ...current,
        cadence: { unit: "day", interval: 1, atUtc: "12:00" },
        anchorAt: "2026-08-01T12:00:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T12:00:00.000Z",
      };

      await expect(repository.replaceSchedule("default", replacement)).resolves.toEqual(
        replacement,
      );
      expect(
        database
          .prepare(
            `SELECT at_utc, anchor_at, last_completed_period_end
             FROM export_schedule
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toEqual({
        at_utc: "12:00",
        anchor_at: "2026-08-01T12:00:00.000Z",
        last_completed_period_end: "2026-08-02T12:00:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("exposes a partially moved completed boundary for an ordinary repair update", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const current: ExportSchedule = {
        ...schedule("default"),
        cadence: { unit: "day", interval: 1, atUtc: "03:17" },
        anchorAt: "2026-08-01T03:17:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T03:17:00.000Z",
      };
      await repository.createSchedule("default", current);
      database.exec(`
        UPDATE export_schedule
        SET at_utc = '12:00', anchor_at = '2026-08-01T12:00:00.000Z'
        WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'
      `);

      const repaired = {
        ...current,
        cadence: { unit: "day", interval: 1, atUtc: "12:00" } as const,
        anchorAt: "2026-08-01T12:00:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T12:00:00.000Z",
      };
      await expect(repository.listSchedules("default")).resolves.toEqual([repaired]);
      await expect(repository.getSchedule("default", "schedule-1")).resolves.toEqual(repaired);
      await expect(repository.replaceSchedule("default", repaired)).resolves.toEqual(repaired);
      expect(
        database
          .prepare(
            `SELECT last_completed_period_end
             FROM export_schedule
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toEqual({ last_completed_period_end: "2026-08-02T12:00:00.000Z" });
    } finally {
      database.close();
    }
  });

  it("isolates tenants, makes duplicate claims idempotent, and retries failures", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-b");
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive, {
        claimTimeoutMs: 60_000,
      });
      await repository.createSchedule("default", schedule("default"));
      await repository.createSchedule("tenant-b", schedule("tenant-b"));

      await expect(repository.listSchedules("default")).resolves.toHaveLength(1);
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toEqual({
        state: "claimed",
      });
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toEqual({
        state: "already-running",
      });

      await repository.failPeriod(
        "default",
        "schedule-1",
        period.key,
        period.end,
        "generation failed",
      );
      expect(
        database
          .prepare(
            `SELECT state, completed_at, failed_at, failure_detail
             FROM export_run
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toMatchObject({
        state: "failed",
        completed_at: null,
        failed_at: period.end,
        failure_detail: "generation failed",
      });
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toEqual({
        state: "claimed",
      });
      await expect(repository.listRuns("default", "schedule-1")).resolves.toEqual([
        expect.objectContaining({
          tenantId: "default",
          scheduleId: "schedule-1",
          periodKey: period.key,
          state: "running",
          failedAt: null,
          failureDetail: null,
        }),
      ]);

      await expect(
        repository.claimPeriod("tenant-b", "schedule-1", period.key, period.end),
      ).resolves.toEqual({ state: "claimed" });
      await expect(repository.listSchedules("tenant-b")).resolves.toEqual([
        expect.objectContaining({ tenantId: "tenant-b" }),
      ]);
    } finally {
      database.close();
    }
  });

  it("stores artifact metadata with its R2 key and readers consume the new tables", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));
      await repository.claimPeriod("default", "schedule-1", period.key, period.end);

      const descriptor: ExportArtifactDescriptor = {
        tenantId: "default",
        scheduleId: "schedule-1",
        periodKey: period.key,
        kind: "json",
        filename: "scheduled-data.json",
        contentType: "application/json; charset=utf-8",
        createdAt: period.end,
      };
      const artifact = await repository.put("default", descriptor, textStream("{}"));
      const storedRow = database
        .prepare("SELECT r2_key FROM export_artifact WHERE tenant_id = ? AND artifact_id = ?")
        .get("default", artifact.artifactId);
      if (storedRow === undefined || typeof storedRow.r2_key !== "string") {
        throw new Error("artifact key fixture was not stored");
      }
      const storedKey = storedRow.r2_key;
      expect(storedKey).toBe(
        `exports/default/schedule-1/${encodeURIComponent(period.key)}/json-${artifact.artifactId}`,
      );
      expect(archive.has(storedKey)).toBe(true);

      await repository.completePeriod("default", "schedule-1", period.key, [artifact], period.end);
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toEqual({ state: "already-completed" });
      if (repository.list === undefined) {
        throw new Error("artifact list reader is not mounted");
      }
      await expect(repository.list("default", "schedule-1")).resolves.toEqual([artifact]);
      const downloaded = await repository.get("default", artifact.artifactId);
      if (downloaded === null) {
        throw new Error("artifact body was not readable");
      }
      expect(downloaded.body).not.toBeNull();
      await expect(new Response(downloaded.body).text()).resolves.toBe("{}");

      if (
        repository.recordDeliveryAttempt === undefined ||
        repository.recordDeliveryFailure === undefined
      ) {
        throw new Error("scheduled export delivery recorders are not mounted");
      }
      database.exec(`
        INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at,
          last_attempt_at, last_outcome, custom_headers_json
        ) VALUES (
          'default', 'email-primary', 'email', 1, 'operator@example.invalid',
          '2026-08-01T00:00:00.000Z', NULL, NULL, '[]'
        )
      `);
      await repository.recordDeliveryAttempt("default", "schedule-1", period.key, period.end, {
        eventId: null,
        digestId: null,
        notificationId: `scheduled-export:schedule-1:${period.key}`,
        channelId: "email-primary",
        attemptNumber: 1,
        outcome: "permanent-failure",
        statusCode: null,
        detail: "raw provider target must not persist",
      });
      expect(
        database
          .prepare(
            `SELECT event_id, digest_id, channel_id, idempotency_key, outcome, detail
             FROM alert_delivery_attempt
             WHERE tenant_id = 'default'`,
          )
          .get(),
      ).toEqual({
        event_id: null,
        digest_id: null,
        channel_id: "email-primary",
        idempotency_key: `scheduled-export:schedule-1:${period.key}`,
        outcome: "permanent-failure",
        detail: "Scheduled export delivery failed permanently.",
      });
      expect(
        database
          .prepare(
            `SELECT last_attempt_at, last_outcome
             FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'email-primary'`,
          )
          .get(),
      ).toEqual({
        last_attempt_at: period.end,
        last_outcome: "permanent-failure",
      });
      await repository.recordDeliveryFailure(
        "default",
        "schedule-1",
        period.key,
        period.end,
        "Email recipient is not permitted by the send binding.",
      );
      const storedDelivery: unknown = database
        .prepare(
          `SELECT state, failure_detail FROM export_run
           WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
        )
        .get();
      expect(storedDelivery).toMatchObject({
        state: "failed",
        failure_detail: "Email recipient is not permitted by the send binding.",
      });
    } finally {
      database.close();
    }
  });
});

function schedule(tenantId: string): ExportSchedule {
  return {
    scheduleId: "schedule-1",
    tenantId,
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "00:00" },
    anchorAt: "2026-08-01T00:00:00Z",
    enabled: true,
    lastCompletedPeriodEnd: null,
    emailChannelId: null,
  };
}

function applyMigrations(database: DatabaseSync): void {
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= "0035_webhook_delivery_log.sql")
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
}

function insertTenant(database: DatabaseSync, tenantId: string): void {
  database
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, tenantId, "2026-08-01T00:00:00.000Z");
}

function sqliteDatabase(database: DatabaseSync): ExportPersistenceDatabase {
  return {
    all(query) {
      return Promise.resolve(database.prepare(query.sql).all(...(query.params as SQLInputValue[])));
    },
    first(query) {
      return Promise.resolve(
        database.prepare(query.sql).get(...(query.params as SQLInputValue[])) ?? null,
      );
    },
    async batch(queries) {
      await Promise.resolve();
      database.exec("BEGIN");
      try {
        const results = queries.map((query) =>
          database.prepare(query.sql).all(...(query.params as SQLInputValue[])),
        );
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function memoryArchive(): R2Bucket & { has(key: string): boolean } {
  const values = new Map<string, Uint8Array>();
  return {
    head: () => Promise.resolve(null),
    async put(key, value) {
      const bytes = await new Response(value as BodyInit).arrayBuffer();
      values.set(key, new Uint8Array(bytes));
      return { size: bytes.byteLength } as R2Object;
    },
    get(key) {
      const value = values.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({
        body: new Response(value).body,
      } as R2ObjectBody);
    },
    createMultipartUpload: () => Promise.reject(new Error("not used")),
    resumeMultipartUpload: () => {
      throw new Error("not used");
    },
    delete: () => Promise.resolve(undefined),
    list: () =>
      Promise.resolve({
        objects: [],
        delimitedPrefixes: [],
        truncated: false,
      }),
    has: (key) => values.has(key),
  };
}

function textStream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}
