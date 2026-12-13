import { describe, expect, it, vi } from "vitest";

import { expireScheduledFailureReports, failureRetentionDays } from "../../src/workers/processor";
import {
  type drainExpiredFailureReports,
  MAX_FAILURE_PURGE_TARGETS_PER_PAGE,
} from "../../src/storage/failure-retention";

describe("scheduled failure-report retention", () => {
  it("uses the bounded default for absent or invalid configuration", () => {
    expect(failureRetentionDays(undefined)).toBe(7);
    expect(failureRetentionDays("")).toBe(7);
    expect(failureRetentionDays("invalid")).toBe(7);
    expect(failureRetentionDays("0")).toBe(7);
    expect(failureRetentionDays("366")).toBe(7);
    expect(failureRetentionDays("3")).toBe(3);
  });

  it("drains every tenant before reporting exhausted work", async () => {
    const drainedTenants: string[] = [];
    let drainCount = 0;
    const drain: typeof drainExpiredFailureReports = vi.fn(
      (input: Parameters<typeof drainExpiredFailureReports>[0]) => {
        expect(input.maxBatches).toBeGreaterThan(1);
        expect(input.limit).toBe(MAX_FAILURE_PURGE_TARGETS_PER_PAGE);
        drainedTenants.push(input.tenantId);
        drainCount += 1;
        return Promise.resolve(
          drainCount === 1
            ? {
                purgedReportCount: 1,
                purgedTriageArchiveCount: 0,
                batches: 100,
                hasMore: true,
              }
            : {
                purgedReportCount: 0,
                purgedTriageArchiveCount: 1,
                batches: 1,
                hasMore: false,
              },
        );
      },
    );
    const env = {
      FAILURE_REPORT_RETENTION_DAYS: "7",
      ARCHIVE: { delete: vi.fn() },
      DB: {
        prepare: () => ({
          all: () =>
            Promise.resolve({
              results: [{ tenant_id: "tenant-a" }, { tenant_id: "tenant-b" }],
            }),
        }),
      },
    } as unknown as Cloudflare.ProcessorEnv;

    await expect(
      expireScheduledFailureReports(env, new Date("2026-08-20T00:00:00Z"), {
        drain,
      }),
    ).rejects.toThrow("1 tenant");

    expect(drain).toHaveBeenCalledTimes(2);
    expect(drainedTenants).toEqual(["tenant-a", "tenant-b"]);
  });
});
