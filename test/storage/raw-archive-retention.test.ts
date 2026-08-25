import { describe, expect, it, vi } from "vitest";

import {
  MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN,
  maintainRawArchives,
  previewRawArchiveRetention,
  resolveRawArchiveRetentionPolicy,
  type RawArchiveRetentionDatabase,
  type RawArchiveSqlCommand,
} from "../../src/storage/raw-archive-retention";

describe("configurable raw archive retention", () => {
  it("keeps aggregate and TLS raw archives forever when config is absent", async () => {
    const database = fakeDatabase([]);
    const remove = vi.fn(async () => undefined);

    await expect(
      maintainRawArchives({ database, archive: { delete: remove }, now: NOW }),
    ).resolves.toMatchObject({ mode: "keep-forever", rawDeleted: 0 });

    expect(resolveRawArchiveRetentionPolicy(undefined)).toEqual({
      mode: "keep-forever",
      retentionDays: null,
    });
    expect(database.allSpy).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("deletes only configured-window candidates and keeps report and receipt lifecycles", async () => {
    const database = fakeDatabase([
      {
        tenant_id: "tenant-synthetic",
        r2_key: "raw/dmarc-aggregate/2026-06-01/expired.xml",
        received_at: "2026-06-01T00:00:00.000Z",
        archive_type: "dmarc-aggregate" as const,
        raw_size: 120,
      },
    ]);
    const remove = vi.fn(async () => undefined);

    const result = await maintainRawArchives({
      database,
      archive: { delete: remove },
      now: NOW,
      retentionDays: "30",
    });

    expect(remove).toHaveBeenCalledWith("raw/dmarc-aggregate/2026-06-01/expired.xml");
    expect(result).toMatchObject({ mode: "window", retentionDays: 30, rawDeleted: 1 });
    expect(database.commands[0]?.params).toEqual([
      "2026-07-25T00:00:00.000Z",
      MAX_RAW_ARCHIVE_RETENTION_TARGETS_PER_RUN + 1,
    ]);
    expect(database.commands[0]?.sql).toContain("raw_deleted_at IS NULL");
    expect(database.commands[0]?.sql).toContain("received_at < ?");
    expect(database.commands[0]?.sql).toContain("GROUP BY candidate.tenant_id, candidate.r2_key");
    expect(database.commands[1]?.sql).toContain("UPDATE report");
    expect(database.commands[2]?.sql).toContain("UPDATE ingest_receipt_event");
    expect(database.commands.slice(1).every(({ sql }) => !sql.includes("DELETE FROM"))).toBe(true);
  });

  it("selects 33 lifecycles, processes 32, and defers the remainder", async () => {
    const rows = Array.from({ length: 33 }, (_, index) => ({
      tenant_id: "tenant-synthetic",
      r2_key: `raw/tlsrpt/2026-01-01/${String(index).padStart(2, "0")}.json`,
      received_at: "2026-01-01T00:00:00.000Z",
      archive_type: "tlsrpt" as const,
      raw_size: 10,
    }));
    const database = fakeDatabase(rows);
    const remove = vi.fn(async () => undefined);

    const result = await maintainRawArchives({
      database,
      archive: { delete: remove },
      now: NOW,
      retentionDays: 30,
    });

    expect(remove).toHaveBeenCalledTimes(32);
    expect(result.decision).toMatchObject({
      maximum: 32,
      attempted: 33,
      disposition: "defer",
      scope: "retention-window",
    });
  });

  it("excludes every actual or hinted failure-report lifecycle in SQL", async () => {
    const database = fakeDatabase([]);

    await maintainRawArchives({
      database,
      archive: { delete: vi.fn(async () => undefined) },
      now: NOW,
      retentionDays: 30,
    });

    const sql = database.commands[0]?.sql ?? "";
    expect(sql).toContain("failure.report_type = 'dmarc-failure'");
    expect(sql).toContain("failure_report_purge_tombstone");
    expect(sql).toContain("triage.report_type_hint = 'dmarc-failure'");
    expect(sql).toContain("triage.detected_report_type = 'dmarc-failure'");
    expect(sql).toContain("triage.requested_report_type = 'dmarc-failure'");
    expect(sql).toContain("raw/dmarc-aggregate/");
    expect(sql).toContain("raw/tlsrpt/");
    expect(sql).not.toContain("raw/dmarc-failure/");
  });

  it("previews deduplicated reclaim counts and reports unmeasured bytes honestly", async () => {
    const database = fakeDatabase([
      {
        archive_type: "dmarc-aggregate" as const,
        object_count: 4,
        measured_bytes: 400,
        unmeasured_object_count: 1,
        oldest_received_at: "2026-05-01T00:00:00.000Z",
      },
      {
        archive_type: "tlsrpt" as const,
        object_count: 2,
        measured_bytes: 80,
        unmeasured_object_count: 0,
        oldest_received_at: "2026-06-01T00:00:00.000Z",
      },
    ]);

    const preview = await previewRawArchiveRetention({
      database,
      tenantId: "tenant-synthetic",
      now: NOW,
      retentionDays: 30,
    });

    expect(preview.stores).toEqual([
      expect.objectContaining({
        store: "dmarc-aggregate",
        reclaimableObjects: 4,
        measuredReclaimableBytes: 400,
        unmeasuredObjects: 1,
      }),
      expect.objectContaining({
        store: "tlsrpt",
        reclaimableObjects: 2,
        measuredReclaimableBytes: 80,
        unmeasuredObjects: 0,
      }),
    ]);
    expect(database.commands[0]?.sql).toContain("GROUP BY report.tenant_id, report.r2_key");
  });
});

const NOW = new Date("2026-08-24T00:00:00.000Z");

function fakeDatabase(rows: readonly unknown[]) {
  const commands: RawArchiveSqlCommand[] = [];
  const allSpy = vi.fn(async (command: RawArchiveSqlCommand) => {
    commands.push(command);
    return rows;
  });
  const database: RawArchiveRetentionDatabase & {
    readonly commands: RawArchiveSqlCommand[];
    readonly allSpy: typeof allSpy;
  } = {
    commands,
    allSpy,
    async all<T>(command: RawArchiveSqlCommand): Promise<readonly T[]> {
      return (await allSpy(command)) as readonly T[];
    },
    batch: vi.fn(async (batch: readonly RawArchiveSqlCommand[]) => {
      commands.push(...batch);
    }),
  };
  return database;
}
