import { describe, expect, it, vi } from "vitest";

import {
  MAX_SCHEDULED_EXPORT_CANDIDATES,
  MAX_SCHEDULED_EXPORT_CLAIMS,
  runScheduledExports,
  type ScheduledExportProcessorOptions,
} from "../../../src/features/exports/processor";

describe("scheduled export processor selection", () => {
  it("requests a fixed bounded cross-tenant due window", async () => {
    const listDueSchedules = vi.fn(() => Promise.resolve({ schedules: [], skippedInvalid: 0 }));
    const schedules = {
      listDueSchedules,
    } as unknown as ScheduledExportProcessorOptions["schedules"];

    await expect(
      runScheduledExports({
        schedules,
        artifacts: {} as ScheduledExportProcessorOptions["artifacts"],
        source: {} as ScheduledExportProcessorOptions["source"],
        now: new Date("2026-08-02T00:15:00.000Z"),
      }),
    ).resolves.toEqual({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 0,
      failures: [],
    });
    expect(listDueSchedules).toHaveBeenCalledWith(
      "2026-08-02T00:15:00.000Z",
      "2026-08-02T00:00:00.000Z",
      MAX_SCHEDULED_EXPORT_CANDIDATES,
    );
  });

  it("caps claims at one per processor invocation", async () => {
    const listDueSchedules = vi.fn(() => Promise.resolve({ schedules: [], skippedInvalid: 0 }));
    const schedules = {
      listDueSchedules,
    } as unknown as ScheduledExportProcessorOptions["schedules"];

    await expect(
      runScheduledExports({
        schedules,
        artifacts: {} as ScheduledExportProcessorOptions["artifacts"],
        source: {} as ScheduledExportProcessorOptions["source"],
        now: new Date("2026-08-02T00:15:00.000Z"),
        maxClaims: MAX_SCHEDULED_EXPORT_CLAIMS + 1,
      }),
    ).rejects.toThrow("scheduled export claim limit is invalid");
    expect(listDueSchedules).not.toHaveBeenCalled();
  });

  it("counts a selected schedule that JavaScript says is not due", async () => {
    const candidate = {
      scheduleId: "schedule-1",
      tenantId: "tenant-a",
      scope: { kind: "all-domains" as const },
      cadence: { unit: "day" as const, interval: 1, atUtc: "00:00" },
      anchorAt: "2026-08-01T00:00:00.000Z",
      enabled: true,
      lastCompletedPeriodEnd: null,
      emailChannelId: null,
      dueAt: "2026-08-02T00:00:00.000Z",
    };
    const listDueSchedules = vi.fn(() =>
      Promise.resolve({ schedules: [candidate], skippedInvalid: 0 }),
    );
    const schedules = {
      listDueSchedules,
    } as unknown as ScheduledExportProcessorOptions["schedules"];

    await expect(
      runScheduledExports({
        schedules,
        artifacts: {} as ScheduledExportProcessorOptions["artifacts"],
        source: {} as ScheduledExportProcessorOptions["source"],
        now: new Date("2026-08-01T12:00:00.000Z"),
      }),
    ).resolves.toEqual({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 1,
      failures: [],
    });
  });
});
