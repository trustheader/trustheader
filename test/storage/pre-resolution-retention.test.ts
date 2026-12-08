import { describe, expect, it, vi } from "vitest";

import {
  clearPreResolutionArchive,
  drainPreResolutionArchives,
  expirePreAdmissionArchive,
  MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN,
  maintainPreResolutionArchives,
  measurePreResolutionRetentionBacklog,
  PRE_ADMISSION_RAW_RETENTION_MS,
  PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS,
  PRE_RESOLUTION_RAW_RETENTION_DAYS,
  type PreResolutionArchiveDatabase,
  type PreResolutionSqlCommand,
  recordPreResolutionArchive,
} from "../../src/storage/pre-resolution-retention";

describe("pre-resolution archive lifecycle", () => {
  it("measures eligible global lifecycle identities before bounded deletion begins", async () => {
    const database = stubDatabase({
      all<T>(command: PreResolutionSqlCommand) {
        expect(command.sql).toContain("COUNT(*) AS eligible_count");
        expect(command.sql).toContain("MIN(received_at) AS oldest_received_at");
        expect(command.params).toEqual([
          "2026-05-03T00:00:00.000Z",
          "2026-07-02T00:00:00.000Z",
          Date.parse("2026-08-01T00:00:00.000Z"),
        ]);
        return Promise.resolve([
          { eligible_count: 10_240, oldest_received_at: "2026-06-01T00:00:00.000Z" },
        ] as T[]);
      },
    });

    await expect(
      measurePreResolutionRetentionBacklog({
        database,
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toEqual({ eligible: 10_240, oldestEligibleAt: "2026-06-01T00:00:00.000Z" });
  });

  it("accounts for one global receipt identity per r2_key", async () => {
    const commands: PreResolutionSqlCommand[] = [];
    let inserted = false;
    const database = stubDatabase({
      run(command) {
        commands.push(command);
        if (command.sql.includes("INSERT INTO pre_resolution_ingest_archive")) {
          const changes = inserted ? 0 : 1;
          inserted = true;
          return Promise.resolve({ changes });
        }
        return Promise.resolve({ changes: 0 });
      },
    });
    const input = {
      r2Key: "raw/unknown/2026-05-01/01SYNTHETIC.eml",
      receivedAt: "2026-05-01T00:00:00.000Z",
      outcome: "unknown" as const,
      observedAt: "2026-05-01T00:01:00.000Z",
    };

    await expect(recordPreResolutionArchive(database, input)).resolves.toBe("recorded");
    await expect(recordPreResolutionArchive(database, input)).resolves.toBe("duplicate");

    expect(commands).toHaveLength(2);
    expect(commands[0]?.sql).toContain("ON CONFLICT (r2_key) DO NOTHING");
    expect(commands[0]?.sql).not.toContain("tenant_id");
    expect(commands[0]?.params).toEqual([
      input.r2Key,
      input.receivedAt,
      input.outcome,
      input.observedAt,
    ]);
  });

  it("clears a stale global identity before tenant-owned processing", async () => {
    const commands: PreResolutionSqlCommand[] = [];
    const database = stubDatabase({
      run(command) {
        commands.push(command);
        return Promise.resolve({ changes: 1 });
      },
    });

    await expect(
      clearPreResolutionArchive(database, "raw/unknown/2026-05-01/01SYNTHETIC.eml"),
    ).resolves.toBe("cleared");

    expect(commands).toEqual([
      {
        sql: "DELETE FROM pre_resolution_ingest_archive WHERE r2_key = ?",
        params: ["raw/unknown/2026-05-01/01SYNTHETIC.eml"],
      },
    ]);
  });

  it("expires a durable-inbox raw object at 24 hours under an exact retention lease", async () => {
    const key = "raw/unknown/2026-05-01/01PRE-ADMISSION.eml";
    const commands: PreResolutionSqlCommand[] = [];
    const database = stubDatabase({
      run(command) {
        commands.push(command);
        return Promise.resolve({ changes: 1 });
      },
      all<T>(command: PreResolutionSqlCommand) {
        commands.push(command);
        return Promise.resolve([{ r2_key: key }] as T[]);
      },
      batch(batch) {
        commands.push(...batch);
        return Promise.resolve();
      },
    });
    const remove = vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve());

    await expect(
      expirePreAdmissionArchive({
        database,
        archive: { delete: remove },
        r2Key: key,
        now: new Date("2026-05-02T00:00:00.000Z"),
      }),
    ).resolves.toEqual({ status: "deleted" });

    expect(PRE_ADMISSION_RAW_RETENTION_MS).toBe(24 * 60 * 60 * 1000);
    expect(commands[0]?.params).toContain("2026-05-01T00:00:00.000Z");
    expect(remove).toHaveBeenCalledExactlyOnceWith(key);
    expect(commands.at(-2)?.sql).toContain("raw_deleted_at");
    expect(commands.at(-1)?.sql).toContain("claim_token = ?");
  });

  it.each([
    ["committed report", { lifecycle_count: 0, report_count: 1, raw_present: 0 }, "retained"],
    ["live processing lease", { lifecycle_count: 1, report_count: 0, raw_present: 1 }, "busy"],
    ["prior expiry", { lifecycle_count: 1, report_count: 0, raw_present: 0 }, "deleted"],
  ] as const)("does not delete through a %s reference", async (_label, classification, status) => {
    const remove = vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve());
    const database = stubDatabase({
      run: () => Promise.resolve({ changes: 0 }),
      all: <T>() => Promise.resolve([classification] as T[]),
    });

    await expect(
      expirePreAdmissionArchive({
        database,
        archive: { delete: remove },
        r2Key: "raw/unknown/2026-05-01/01REFERENCE.eml",
        now: new Date("2026-05-02T00:00:00.000Z"),
      }),
    ).resolves.toEqual({ status });
    expect(remove).not.toHaveBeenCalled();
  });

  it("bounds a run to 32 identities and explicitly defers the remainder", async () => {
    const targets = Array.from(
      { length: MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1 },
      (_, index) => ({
        r2_key: `raw/unknown/2026-06-01/${String(index).padStart(2, "0")}.eml`,
        received_at: "2026-06-01T00:00:00.000Z",
        raw_present: 1,
        action: "delete-raw" as const,
      }),
    );
    const commands: PreResolutionSqlCommand[] = [];
    const database = stubDatabase({
      onClaim(command) {
        commands.push(command);
      },
      all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
        commands.push(command);
        return Promise.resolve(targets as T[]);
      },
      batch(batch) {
        commands.push(...batch);
        return Promise.resolve();
      },
    });
    const remove = vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve());

    await expect(
      maintainPreResolutionArchives({
        database,
        archive: { delete: remove },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      rawDeleted: 32,
      lifecycleDeleted: 0,
      decision: {
        dimension: "pre-resolution-archive-targets",
        scope: "retention-window",
        maximum: 32,
        attempted: 33,
        disposition: "defer",
        reason: "pre-resolution-retention-work-deferred",
      },
    });

    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(targets.slice(0, 32).map(({ r2_key }) => r2_key));
    expect(commands[0]?.params).toEqual([
      "2026-05-03T00:00:00.000Z",
      "2026-05-03T00:00:00.000Z",
      "2026-07-02T00:00:00.000Z",
      Date.parse("2026-08-01T00:00:00.000Z"),
      33,
    ]);
    const claims = commands.filter((command) => isRetentionClaim(command));
    expect(claims).toHaveLength(1);
    expect(claims[0]?.params.slice(3, -3)).toEqual(
      targets.slice(0, 32).map(({ r2_key }) => r2_key),
    );
  });

  it("drains more than the reference daily expiry volume with bulk R2 and D1 work", async () => {
    const targetCount = 10_240;
    let remaining = targetCount;
    const remove = vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve());
    const database = stubDatabase({
      all<T>() {
        const count = Math.min(remaining, MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1);
        return Promise.resolve(
          Array.from({ length: count }, (_, index) => ({
            r2_key: `raw/unknown/2026-06-01/${String(targetCount - remaining + index).padStart(5, "0")}.eml`,
            received_at: "2026-06-01T00:00:00.000Z",
            raw_present: 1,
            action: "delete-raw" as const,
          })) as T[],
        );
      },
      batch(commands) {
        remaining -= commands.filter((command) =>
          command.sql.startsWith("UPDATE pre_resolution_ingest_archive"),
        ).length;
        return Promise.resolve();
      },
    });

    await expect(
      drainPreResolutionArchives({
        database,
        archive: { delete: remove },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({
      rawDeleted: targetCount,
      lifecycleDeleted: 0,
      batches: 320,
      hasMore: false,
    });
    expect(remove).toHaveBeenCalledTimes(320);
    expect(remaining).toBe(0);
  });

  it("deletes raw first, retains lifecycle evidence to day 90, and is retry-safe", async () => {
    const events: string[] = [];
    const database = stubDatabase({
      all: <T>() =>
        Promise.resolve([
          {
            r2_key: "raw/unknown/2026-04-01/expired.eml",
            received_at: "2026-04-01T00:00:00.000Z",
            raw_present: 1,
            action: "delete-lifecycle" as const,
          },
          {
            r2_key: "raw/unknown/2026-06-01/evidence.eml",
            received_at: "2026-06-01T00:00:00.000Z",
            raw_present: 0,
            action: "delete-lifecycle" as const,
          },
        ] as T[]),
      run(command) {
        if (command.sql.includes("INSERT INTO pre_resolution_processing_lease")) {
          return Promise.resolve({ changes: 1 });
        }
        events.push(command.sql.startsWith("DELETE") ? "lifecycle" : "raw-marker");
        return Promise.resolve({ changes: 0 });
      },
      batch(commands) {
        for (const command of commands) {
          events.push(command.sql.startsWith("DELETE") ? "lifecycle" : "raw-marker");
        }
        return Promise.resolve();
      },
    });

    await expect(
      maintainPreResolutionArchives({
        database,
        archive: {
          delete() {
            events.push("raw");
            return Promise.resolve();
          },
        },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({
      rawDeleted: 1,
      lifecycleDeleted: 2,
      decision: { disposition: "admit" },
    });

    expect(events).toEqual(["raw", "lifecycle", "lifecycle"]);
    expect(PRE_RESOLUTION_RAW_RETENTION_DAYS).toBe(30);
    expect(PRE_RESOLUTION_LIFECYCLE_RETENTION_DAYS).toBe(90);
  });

  it("stops after a partial database failure and replays the same raw deletion safely", async () => {
    const target = {
      r2_key: "raw/unknown/2026-06-01/replay.eml",
      received_at: "2026-06-01T00:00:00.000Z",
      raw_present: 1,
      action: "delete-raw" as const,
    };
    let remaining = true;
    let batchAttempts = 0;
    const remove = vi.fn<(keys: string | string[]) => Promise<void>>(() => Promise.resolve());
    const database = stubDatabase({
      all: <T>() => Promise.resolve((remaining ? [target] : []) as T[]),
      batch() {
        batchAttempts += 1;
        if (batchAttempts === 1) return Promise.reject(new Error("temporary D1 failure"));
        remaining = false;
        return Promise.resolve();
      },
    });
    const input = {
      database,
      archive: { delete: remove },
      now: new Date("2026-08-01T00:00:00.000Z"),
    } as const;

    await expect(drainPreResolutionArchives(input)).rejects.toThrow("temporary D1 failure");
    await expect(drainPreResolutionArchives(input)).resolves.toMatchObject({
      rawDeleted: 1,
      lifecycleDeleted: 0,
      batches: 1,
      hasMore: false,
    });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenNthCalledWith(1, [target.r2_key]);
    expect(remove).toHaveBeenNthCalledWith(2, [target.r2_key]);
  });

  it("continues through an eligible arrival added between bounded batches", async () => {
    const initial = Array.from(
      { length: MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1 },
      (_, index) => `raw/unknown/2026-06-01/${String(index).padStart(2, "0")}.eml`,
    );
    const concurrentKey = "raw/unknown/2026-06-01/concurrent.eml";
    const remaining = new Set(initial);
    let batches = 0;
    const database = stubDatabase({
      all: <T>() =>
        Promise.resolve(
          [...remaining]
            .sort()
            .slice(0, MAX_PRE_RESOLUTION_PURGE_TARGETS_PER_RUN + 1)
            .map((r2Key) => ({
              r2_key: r2Key,
              received_at: "2026-06-01T00:00:00.000Z",
              raw_present: 1,
              action: "delete-raw" as const,
            })) as T[],
        ),
      batch(commands) {
        batches += 1;
        for (const command of commands) {
          if (command.sql.startsWith("UPDATE pre_resolution_ingest_archive")) {
            remaining.delete(String(command.params[1]));
          }
        }
        if (batches === 1) remaining.add(concurrentKey);
        return Promise.resolve();
      },
    });

    await expect(
      drainPreResolutionArchives({
        database,
        archive: { delete: () => Promise.resolve() },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({
      rawDeleted: initial.length + 1,
      lifecycleDeleted: 0,
      batches: 2,
      hasMore: false,
    });
    expect(remaining).toEqual(new Set());
  });

  it("has no tenant read or counting surface", async () => {
    const commands: PreResolutionSqlCommand[] = [];
    const database = stubDatabase({
      all(command) {
        commands.push(command);
        return Promise.resolve([]);
      },
    });

    await maintainPreResolutionArchives({
      database,
      archive: { delete: () => Promise.resolve() },
      now: new Date("2026-08-01T00:00:00.000Z"),
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]?.sql).not.toContain("tenant_id");
    expect(commands[0]?.sql).not.toContain("ingest_receipt_event");
    expect(commands[0]?.sql).not.toContain("ingest_triage");
  });
});

function isRetentionClaim(command: PreResolutionSqlCommand): boolean {
  return (
    command.sql.startsWith("INSERT INTO pre_resolution_processing_lease") &&
    command.sql.includes("RETURNING r2_key")
  );
}

function stubDatabase(
  overrides: Partial<PreResolutionArchiveDatabase> & {
    onClaim?(command: PreResolutionSqlCommand): void;
  },
): PreResolutionArchiveDatabase {
  return {
    run:
      overrides.run ??
      ((command) =>
        Promise.resolve({
          changes: command.sql.includes("INSERT INTO pre_resolution_processing_lease") ? 1 : 0,
        })),
    all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
      if (isRetentionClaim(command)) {
        overrides.onClaim?.(command);
        return Promise.resolve(command.params.slice(3, -3).map((r2_key) => ({ r2_key })) as T[]);
      }
      return overrides.all?.<T>(command) ?? Promise.resolve([]);
    },
    batch: overrides.batch ?? (() => Promise.resolve()),
  };
}
