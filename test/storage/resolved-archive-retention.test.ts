import { describe, expect, it, vi } from "vitest";
import {
  MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN,
  RESOLVED_ARCHIVE_LIFECYCLE_RETENTION_DAYS,
  RESOLVED_ARCHIVE_RAW_RETENTION_DAYS,
  maintainResolvedNonReportArchives,
  type ResolvedArchiveRetentionDatabase,
  type ResolvedArchiveSqlCommand,
} from "../../src/storage/resolved-archive-retention";

describe("tenant-resolved non-report archive retention", () => {
  it("deletes at most 32 expired raw objects while keeping lifecycle rows", async () => {
    const rows = Array.from({ length: 33 }, (_, index) => ({
      tenant_id: "tenant-synthetic",
      r2_key: `raw/unknown/2026-06-01/${String(index).padStart(2, "0")}.eml`,
      received_at: "2026-06-01T00:00:00.000Z",
      raw_present: 1,
      action: "delete-raw" as const,
    }));
    const commands: ResolvedArchiveSqlCommand[] = [];
    const database: ResolvedArchiveRetentionDatabase = {
      async all(command: ResolvedArchiveSqlCommand) {
        commands.push(command);
        return rows;
      },
      run: vi.fn(async (command) => {
        commands.push(command);
        return { changes: 1 };
      }),
      batch: vi.fn(async (batch) => {
        commands.push(...batch);
      }),
    };
    const remove = vi.fn(async () => undefined);

    const result = await maintainResolvedNonReportArchives({
      database,
      archive: { delete: remove },
      now: new Date("2026-08-01T00:00:00.000Z"),
    });

    expect(RESOLVED_ARCHIVE_RAW_RETENTION_DAYS).toBe(30);
    expect(RESOLVED_ARCHIVE_LIFECYCLE_RETENTION_DAYS).toBe(90);
    expect(MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN).toBe(32);
    expect(remove).toHaveBeenCalledTimes(32);
    expect(result.rawDeleted).toBe(32);
    expect(result.decision).toMatchObject({
      maximum: 32,
      attempted: 33,
      disposition: "defer",
      reason: "resolved-non-report-retention-work-deferred",
    });
    expect(commands[0]?.params).toEqual([
      "2026-05-03T00:00:00.000Z",
      "2026-05-03T00:00:00.000Z",
      "2026-07-02T00:00:00.000Z",
      MAX_RESOLVED_ARCHIVE_PURGE_TARGETS_PER_RUN + 1,
    ]);
    expect(commands[0]?.sql).toContain("receipt.tenant_id = triage.tenant_id");
    expect(commands[0]?.sql).toContain("receipt.r2_key = triage.r2_key");
    expect(commands[0]?.sql).toContain("triage.kind IN ('unknown', 'malformed')");
    expect(commands[0]?.sql).toContain("triage.kind = 'duplicate'");
    expect(commands[0]?.sql).toContain("triage.error_code = 'duplicate-report'");
    expect(commands[0]?.sql).toContain("NOT EXISTS");
    expect(commands[0]?.sql).toContain("FROM report AS accepted");
    expect(commands[0]?.sql).not.toContain("pre_resolution_ingest_archive");
    expect(
      commands.slice(1).every(({ sql }) => sql.startsWith("UPDATE ingest_receipt_event")),
    ).toBe(true);
  });

  it("keeps the exact 30-day boundary and is retry-safe after marking raw deletion", async () => {
    const commands: ResolvedArchiveSqlCommand[] = [];
    let selection = 0;
    const database: ResolvedArchiveRetentionDatabase = {
      async all(command: ResolvedArchiveSqlCommand) {
        commands.push(command);
        selection += 1;
        return selection === 1
          ? [
              {
                tenant_id: "tenant-synthetic",
                r2_key: "raw/unknown/2026-07-01/expired.eml",
                received_at: "2026-07-01T23:59:59.999Z",
                raw_present: 1,
                action: "delete-raw" as const,
              },
            ]
          : [];
      },
      run: vi.fn(async (command) => {
        commands.push(command);
        return { changes: 1 };
      }),
      batch: vi.fn(async (batch) => {
        commands.push(...batch);
      }),
    };
    const remove = vi.fn(async () => undefined);
    const input = {
      database,
      archive: { delete: remove },
      now: new Date("2026-08-01T00:00:00.000Z"),
    } as const;

    await expect(maintainResolvedNonReportArchives(input)).resolves.toMatchObject({
      rawDeleted: 1,
    });
    await expect(maintainResolvedNonReportArchives(input)).resolves.toMatchObject({
      rawDeleted: 0,
    });

    expect(remove).toHaveBeenCalledOnce();
    expect(commands[0]?.sql).toContain("receipt.received_at < ?");
    expect(commands[0]?.sql).toContain("receipt.raw_deleted_at IS NULL");
    expect(commands[1]).toMatchObject({
      params: [
        "2026-08-01T00:00:00.000Z",
        "tenant-synthetic",
        "raw/unknown/2026-07-01/expired.eml",
      ],
    });
  });

  it("expires the receipt and all of its outcome rows together after 90 days", async () => {
    const commands: ResolvedArchiveSqlCommand[] = [];
    const database: ResolvedArchiveRetentionDatabase = {
      async all(command) {
        commands.push(command);
        return [
          {
            tenant_id: "tenant-synthetic",
            r2_key: "raw/unknown/2026-04-01/lifecycle-expired.eml",
            received_at: "2026-04-01T00:00:00.000Z",
            raw_present: 0,
            action: "delete-lifecycle" as const,
          },
        ];
      },
      run: async (command) => {
        commands.push(command);
        return { changes: 1 };
      },
      batch: vi.fn(async (batch) => {
        commands.push(...batch);
      }),
    };
    const remove = vi.fn(async () => undefined);

    await expect(
      maintainResolvedNonReportArchives({
        database,
        archive: { delete: remove },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({ rawDeleted: 0, lifecycleDeleted: 1 });

    expect(remove).not.toHaveBeenCalled();
    expect(commands[0]?.params).toEqual([
      "2026-05-03T00:00:00.000Z",
      "2026-05-03T00:00:00.000Z",
      "2026-07-02T00:00:00.000Z",
      33,
    ]);
    expect(commands[1]?.sql).toContain("DELETE FROM ingest_triage");
    expect(commands[2]?.sql).toContain("DELETE FROM ingest_receipt_event");
    expect(commands.slice(1).every(({ params }) => params.includes("tenant-synthetic"))).toBe(true);
  });

  it("rejects a target that crosses the tenant-scoped raw ingest boundary", async () => {
    const database: ResolvedArchiveRetentionDatabase = {
      async all() {
        return [
          {
            tenant_id: "tenant-synthetic",
            r2_key: "private/unscoped.eml",
            received_at: "2026-06-01T00:00:00.000Z",
            raw_present: 1,
            action: "delete-raw" as const,
          },
        ];
      },
      run: async () => ({ changes: 1 }),
      batch: async () => undefined,
    };
    const remove = vi.fn(async () => undefined);

    await expect(
      maintainResolvedNonReportArchives({
        database,
        archive: { delete: remove },
        now: new Date("2026-08-01T00:00:00.000Z"),
      }),
    ).rejects.toThrow("resolved archive retention target is invalid");
    expect(remove).not.toHaveBeenCalled();
  });
});
