import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FAILURE_REPORT_RETENTION_DAYS,
  drainExpiredFailureReports,
  expireFailureReports,
  FAILURE_REPORT_PRIVACY_NOTICE,
  type FailureRetentionDatabase,
  purgeFailureReport,
  purgeFailureReportsForDomain,
  resolveFailureRetentionPolicy,
} from "../../src/storage/failure-retention";
import type { SqlCommand } from "../../src/storage/report-writer";

describe("failure-report retention policy", () => {
  it("uses a conservative seven-day default and accepts an explicit bounded override", () => {
    expect(DEFAULT_FAILURE_REPORT_RETENTION_DAYS).toBe(7);
    expect(resolveFailureRetentionPolicy()).toMatchObject({
      retentionDays: 7,
      maxAgeSeconds: 7 * 24 * 60 * 60,
    });
    expect(resolveFailureRetentionPolicy({ retentionDays: 3 })).toMatchObject({
      retentionDays: 3,
    });
    expect(() => resolveFailureRetentionPolicy({ retentionDays: 0 })).toThrow("retentionDays");
    expect(() => resolveFailureRetentionPolicy({ retentionDays: 366 })).toThrow("retentionDays");
    expect(FAILURE_REPORT_PRIVACY_NOTICE.rawArchive).toContain("exception to permanent archival");
  });

  it("keeps the pre-delete tombstone guard and finalizes the receipt marker after raw deletion", async () => {
    const events: string[] = [];
    const batches: (readonly SqlCommand[])[] = [];
    const database: FailureRetentionDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({
          tenant_id: "tenant-a",
          report_id: 77,
          r2_key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
        } as T);
      },
      all: () => Promise.resolve([]),
      batch(commands) {
        const hasTombstone = commands.some(({ sql }) =>
          sql.includes("INSERT OR IGNORE INTO failure_report_purge_tombstone"),
        );
        const hasReceiptMarker = commands.some(({ sql }) =>
          sql.includes("UPDATE ingest_receipt_event"),
        );
        events.push(hasTombstone && hasReceiptMarker ? "finalization" : "tombstone");
        batches.push(commands);
        return Promise.resolve();
      },
    };
    const archive = {
      delete(key: string) {
        events.push(`raw:${key}`);
        return Promise.resolve();
      },
    };

    await expect(
      purgeFailureReport({
        database,
        archive,
        tenantId: "tenant-a",
        reportId: 77,
      }),
    ).resolves.toEqual({ status: "purged", reportId: 77 });

    expect(events).toEqual([
      "tombstone",
      "raw:raw/dmarc-failure/2026-08-18/synthetic.eml",
      "finalization",
    ]);
    expect(batches[0]?.[0]?.sql).toContain("INSERT OR IGNORE INTO failure_report_purge_tombstone");
    expect(batches[0]?.[0]?.params).toEqual([
      "tenant-a",
      "raw/dmarc-failure/2026-08-18/synthetic.eml",
    ]);
    const finalization = batches[1] ?? [];
    expect(finalization[0]?.sql).toContain("INSERT OR IGNORE INTO failure_report_purge_tombstone");
    expect(finalization[1]).toMatchObject({
      sql: expect.stringContaining("UPDATE ingest_receipt_event"),
      params: [expect.any(String), "tenant-a", "raw/dmarc-failure/2026-08-18/synthetic.eml"],
    });
    const sql = finalization.map(({ sql: statement }) => statement);
    expect(sql).toEqual(
      expect.arrayContaining([
        expect.stringContaining("DELETE FROM report_authenticity_replay"),
        expect.stringContaining("DELETE FROM report_authenticity_reason"),
        expect.stringContaining("DELETE FROM report_warning"),
        expect.stringContaining("DELETE FROM dmarc_failure_report"),
        expect.stringContaining("DELETE FROM ingest_triage"),
        expect.stringContaining("DELETE FROM report"),
      ]),
    );
    expect(
      sql.some((statement) => statement.includes("DELETE FROM report_authenticity_override")),
    ).toBe(false);
    expect(finalization.slice(2).every(({ params }) => params.includes("tenant-a"))).toBe(true);
  });

  it("keeps the tombstone but does not remove derived data when raw deletion fails", async () => {
    const batches: (readonly SqlCommand[])[] = [];
    const batch = vi.fn((commands: readonly SqlCommand[]) => {
      batches.push(commands);
      return Promise.resolve();
    });
    const database: FailureRetentionDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({
          tenant_id: "tenant-a",
          report_id: 77,
          r2_key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
        } as T);
      },
      all: () => Promise.resolve([]),
      batch,
    };

    await expect(
      purgeFailureReport({
        database,
        archive: { delete: () => Promise.reject(new Error("R2 unavailable")) },
        tenantId: "tenant-a",
        reportId: 77,
      }),
    ).rejects.toThrow("R2 unavailable");
    expect(batch).toHaveBeenCalledOnce();
    expect(batches[0]?.[0]?.sql).toContain("INSERT OR IGNORE INTO failure_report_purge_tombstone");
    expect(batches[0]?.[0]?.params).toEqual([
      "tenant-a",
      "raw/dmarc-failure/2026-08-18/synthetic.eml",
    ]);
    expect(batches.flat().some(({ sql }) => sql.includes("UPDATE ingest_receipt_event"))).toBe(
      false,
    );
  });

  it("does not delete raw or derived data when the tombstone write fails", async () => {
    const archiveDelete = vi.fn(() => Promise.resolve());
    const database: FailureRetentionDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({
          tenant_id: "tenant-a",
          report_id: 77,
          r2_key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
        } as T);
      },
      all: () => Promise.resolve([]),
      batch: () => Promise.reject(new Error("D1 unavailable")),
    };

    await expect(
      purgeFailureReport({
        database,
        archive: { delete: archiveDelete },
        tenantId: "tenant-a",
        reportId: 77,
      }),
    ).rejects.toThrow("D1 unavailable");
    expect(archiveDelete).not.toHaveBeenCalled();
  });

  it("tombstones a triage-only archive before deleting raw and triage rows", async () => {
    const events: string[] = [];
    const database: FailureRetentionDatabase = {
      first: () => Promise.resolve(null),
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        return Promise.resolve(
          (command.sql.includes("FROM ingest_triage")
            ? [
                {
                  tenant_id: "tenant-a",
                  r2_key: "raw/unknown/2026-08-01/malformed.eml",
                },
              ]
            : []) as T[],
        );
      },
      batch(commands) {
        events.push(
          commands.some(({ sql }) =>
            sql.includes("INSERT OR IGNORE INTO failure_report_purge_tombstone"),
          )
            ? "tombstone"
            : "derived",
        );
        return Promise.resolve();
      },
    };

    await expect(
      expireFailureReports({
        database,
        archive: {
          delete() {
            events.push("raw");
            return Promise.resolve();
          },
        },
        tenantId: "tenant-a",
        now: new Date("2026-08-20T00:00:00.000Z"),
        retentionDays: 7,
      }),
    ).resolves.toMatchObject({
      triageArchiveTargets: [
        {
          tenantId: "tenant-a",
          r2Key: "raw/unknown/2026-08-01/malformed.eml",
        },
      ],
    });
    expect(events).toEqual(["tombstone", "raw", "derived"]);
  });

  it("enforces one oldest-first target budget across expired reports and triage archives", async () => {
    const database: FailureRetentionDatabase = {
      first: () => Promise.resolve(null),
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        if (command.sql.includes("FROM ingest_triage")) {
          return Promise.resolve([
            {
              tenant_id: "tenant-a",
              r2_key: "raw/unknown/2026-08-01/older-triage.eml",
              received_at: "2026-08-01T00:00:00.000Z",
            } as T,
          ]);
        }
        return Promise.resolve([
          {
            tenant_id: "tenant-a",
            report_id: 77,
            r2_key: "raw/dmarc-failure/2026-08-02/newer-report.eml",
            received_at: "2026-08-02T00:00:00.000Z",
          } as T,
        ]);
      },
      batch: () => Promise.resolve(),
    };
    const deleted: string[] = [];

    await expect(
      expireFailureReports({
        database,
        archive: {
          delete(key) {
            deleted.push(key);
            return Promise.resolve();
          },
        },
        tenantId: "tenant-a",
        now: new Date("2026-08-20T00:00:00.000Z"),
        retentionDays: 7,
        limit: 1,
      }),
    ).resolves.toEqual({
      purgedReportIds: [],
      triageArchiveTargets: [
        {
          tenantId: "tenant-a",
          r2Key: "raw/unknown/2026-08-01/older-triage.eml",
        },
      ],
      hasMore: true,
    });
    expect(deleted).toEqual(["raw/unknown/2026-08-01/older-triage.eml"]);
  });

  it("purges live failure reports archived under raw/unknown but rejects unrelated prefixes", async () => {
    let key = "raw/unknown/2026-08-18/live.eml";
    const deleted: string[] = [];
    const database: FailureRetentionDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({
          tenant_id: "tenant-a",
          report_id: 77,
          r2_key: key,
        } as T);
      },
      all: () => Promise.resolve([]),
      batch: () => Promise.resolve(),
    };
    const archive = {
      delete(value: string) {
        deleted.push(value);
        return Promise.resolve();
      },
    };

    await expect(
      purgeFailureReport({
        database,
        archive,
        tenantId: "tenant-a",
        reportId: 77,
      }),
    ).resolves.toEqual({ status: "purged", reportId: 77 });
    expect(deleted).toEqual(["raw/unknown/2026-08-18/live.eml"]);

    key = "raw/dmarc-aggregate/2026-08-18/wrong.xml";
    await expect(
      purgeFailureReport({
        database,
        archive,
        tenantId: "tenant-a",
        reportId: 77,
      }),
    ).rejects.toThrow("storage boundary");
  });

  it("supports bounded per-domain purge and expiry across raw and derived stores", async () => {
    const targets = [
      {
        tenant_id: "tenant-a",
        report_id: 77,
        r2_key: "raw/dmarc-failure/2026-08-01/first.eml",
        received_at: "2026-08-01T00:00:00.000Z",
      },
      {
        tenant_id: "tenant-a",
        report_id: 78,
        r2_key: "raw/dmarc-failure/2026-08-02/second.eml",
        received_at: "2026-08-02T00:00:00.000Z",
      },
    ];
    const allCommands: SqlCommand[] = [];
    const database: FailureRetentionDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const reportId = command.params.at(-1);
        return Promise.resolve(
          (targets.find((target) => target.report_id === reportId) as T) ?? null,
        );
      },
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        allCommands.push(command);
        if (command.sql.includes("FROM ingest_triage")) {
          return Promise.resolve([]);
        }
        return Promise.resolve(targets.map((target) => target as T));
      },
      batch: () => Promise.resolve(),
    };
    const deleted: string[] = [];
    const archive = {
      delete(key: string) {
        deleted.push(key);
        return Promise.resolve();
      },
    };

    await expect(
      purgeFailureReportsForDomain({
        database,
        archive,
        tenantId: "tenant-a",
        policyDomain: "example.invalid",
        limit: 16,
      }),
    ).resolves.toEqual({
      purgedReportIds: [77, 78],
      hasMore: false,
    });
    expect(allCommands[0]?.params).toEqual(["tenant-a", "example.invalid", 17]);

    deleted.length = 0;
    await expect(
      expireFailureReports({
        database,
        archive,
        tenantId: "tenant-a",
        now: new Date("2026-08-20T00:00:00.000Z"),
        retentionDays: 7,
        limit: 16,
      }),
    ).resolves.toEqual({
      purgedReportIds: [77, 78],
      triageArchiveTargets: [],
      hasMore: false,
    });
    expect(allCommands[1]?.params).toEqual(["tenant-a", "2026-08-13T00:00:00.000Z", 17]);
    expect(deleted).toHaveLength(2);
  });

  it("purges already-selected domain targets without point lookups", async () => {
    const pointLookup = vi.fn(() => Promise.reject(new Error("point lookup must not run")));
    const database: FailureRetentionDatabase = {
      first: pointLookup,
      all<T>(): Promise<readonly T[]> {
        return Promise.resolve([
          {
            tenant_id: "tenant-a",
            report_id: 77,
            r2_key: "raw/dmarc-failure/2026-08-01/selected.eml",
          } as T,
        ]);
      },
      batch: () => Promise.resolve(),
    };

    await expect(
      purgeFailureReportsForDomain({
        database,
        archive: { delete: () => Promise.resolve() },
        tenantId: "tenant-a",
        policyDomain: "example.invalid",
      }),
    ).resolves.toEqual({ purgedReportIds: [77], hasMore: false });
    expect(pointLookup).not.toHaveBeenCalled();
  });

  it.each([
    [
      "manual domain purge",
      (database: FailureRetentionDatabase) =>
        purgeFailureReportsForDomain({
          database,
          archive: { delete: () => Promise.resolve() },
          tenantId: "tenant-a",
          policyDomain: "example.invalid",
          limit: 17,
        }),
    ],
    [
      "scheduled expiry",
      (database: FailureRetentionDatabase) =>
        expireFailureReports({
          database,
          archive: { delete: () => Promise.resolve() },
          tenantId: "tenant-a",
          now: new Date("2026-08-20T00:00:00.000Z"),
          retentionDays: 7,
          limit: 17,
        }),
    ],
  ])("caps %s target work per page", async (_name, run) => {
    const database: FailureRetentionDatabase = {
      first: () => Promise.resolve(null),
      all: () => Promise.resolve([]),
      batch: () => Promise.resolve(),
    };

    await expect(run(database)).rejects.toThrow("1 through 16");
  });

  it("caps a multi-page expiry drain below the Workers subrequest ceiling", async () => {
    const database: FailureRetentionDatabase = {
      first: () => Promise.resolve(null),
      all: () => Promise.resolve([]),
      batch: () => Promise.resolve(),
    };

    await expect(
      drainExpiredFailureReports({
        database,
        archive: { delete: () => Promise.resolve() },
        tenantId: "tenant-a",
        now: new Date("2026-08-20T00:00:00.000Z"),
        retentionDays: 7,
        maxBatches: 101,
      }),
    ).rejects.toThrow("1 through 100");
  });

  it("drains more than one scheduled expiry page within the work budget", async () => {
    const targets = Array.from({ length: 35 }, (_, index) => ({
      tenant_id: "tenant-a",
      report_id: index + 1,
      r2_key: `raw/dmarc-failure/2026-08-01/report-${String(index + 1)}.eml`,
      received_at: `2026-08-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    }));
    const database: FailureRetentionDatabase = {
      first<T>(command: SqlCommand): Promise<T | null> {
        const reportId = command.params.at(-1);
        return Promise.resolve(
          (targets.find((target) => target.report_id === reportId) as T) ?? null,
        );
      },
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        if (command.sql.includes("FROM ingest_triage")) return Promise.resolve([]);
        const limit = command.params.at(-1);
        if (typeof limit !== "number") throw new Error("limit missing");
        return Promise.resolve(targets.slice(0, limit) as T[]);
      },
      batch(commands): Promise<void> {
        const deletion = commands.find((command) => command.sql.includes("DELETE FROM report\n"));
        const reportId = deletion?.params[1];
        const index = targets.findIndex((target) => target.report_id === reportId);
        if (index >= 0) targets.splice(index, 1);
        return Promise.resolve();
      },
    };
    const deleted: string[] = [];

    await expect(
      drainExpiredFailureReports({
        database,
        archive: {
          delete(key) {
            deleted.push(key);
            return Promise.resolve();
          },
        },
        tenantId: "tenant-a",
        now: new Date("2026-08-20T00:00:00.000Z"),
        retentionDays: 7,
        limit: 16,
        maxBatches: 4,
      }),
    ).resolves.toEqual({
      purgedReportCount: 35,
      purgedTriageArchiveCount: 0,
      batches: 3,
      hasMore: false,
    });
    expect(deleted).toHaveLength(35);
    expect(targets).toEqual([]);
  });
});
