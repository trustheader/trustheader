import { describe, expect, it, vi } from "vitest";

import { RETAINED_RECONCILIATION_CRON } from "../../src/maintenance/reconcile/production";
import processorWorker, { createProcessorHandler } from "../../src/workers/processor";

const maintenance = vi.hoisted(() => ({
  retention: vi.fn(async () => ({ deleted: 0 })),
  reconciliation: vi.fn(async () => ({ failed: 0 })),
  replay: vi.fn(async () => ({ replayed: 0 })),
}));

vi.mock("../../src/storage/inbound-retention", () => ({
  createD1InboundEvidenceRetentionDatabase: vi.fn(),
  runInboundEvidenceRetention: maintenance.retention,
}));
vi.mock("../../src/maintenance/reconcile/production", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/maintenance/reconcile/production")>()),
  runRetainedReconciliation: maintenance.reconciliation,
}));
vi.mock("../../src/storage/pre-resolution-replay", () => ({
  replayPreResolutionArchives: maintenance.replay,
}));

describe("processor inbound capture expiry maintenance", () => {
  it("runs bounded expiry on the existing five-minute maintenance trigger", async () => {
    const run = vi.fn(async () => ({ meta: { changes: 2 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const scheduledExportWork = vi.fn(async () => ({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 0,
      failures: [],
    }));
    const handler = createProcessorHandler({
      scheduledExportWork,
    });

    await handler.scheduled(
      { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
      { DB: { prepare } } as unknown as Cloudflare.ProcessorEnv,
    );

    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]?.[0]).toContain("DELETE FROM inbound_capture");
    expect(bind).toHaveBeenCalledWith(expect.any(String), 2048);
    expect(scheduledExportWork).toHaveBeenCalledOnce();
  });

  it.each([
    ["D1 DB is overloaded. Requests queued for too long.", "overloaded", "D1 was overloaded."],
    ["D1 DB internal error", "internal", "D1 reported an internal error."],
    ["D1 query timed out", "timeout", "D1 timed out."],
    ["Unrecognised database failure", "unknown", "D1 operation failed."],
  ])(
    "logs a structured %s capture expiry failure and continues maintenance",
    async (detail, code, message) => {
      maintenance.retention.mockClear();
      maintenance.reconciliation.mockClear();
      maintenance.replay.mockClear();
      const privateDetail =
        'SELECT synthetic_body FROM report WHERE sender = "probe@example.invalid"';
      let now = Date.UTC(2026, 0, 1);
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const run = vi.fn(async () => {
        now += 37;
        throw new Error("D1_ERROR", { cause: new Error(`${detail}\n${privateDetail}`) });
      });
      const statement = { bind: () => statement, run } as unknown as D1PreparedStatement;
      const prepare = vi.fn(() => statement);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const scheduledExportWork = vi.fn(async () => ({
        tenants: 0,
        results: {},
        skippedInvalid: 0,
        skippedNotDue: 0,
        failures: [],
      }));
      const handler = createProcessorHandler({ scheduledExportWork });

      try {
        await expect(
          handler.scheduled(
            { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
            { DB: { prepare } } as unknown as Cloudflare.ProcessorEnv,
          ),
        ).rejects.toThrow("inbound capture expiry failed");
        expect(maintenance.retention).toHaveBeenCalledOnce();
        expect(maintenance.reconciliation).toHaveBeenCalledOnce();
        expect(maintenance.replay).toHaveBeenCalledOnce();
        expect(scheduledExportWork).toHaveBeenCalledOnce();
        const event = error.mock.calls
          .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
          .find((value) => value.event === "inbound-capture-expiry-failed");
        expect(event).toMatchObject({
          worker: "processor",
          level: "error",
          cron: RETAINED_RECONCILIATION_CRON,
          errorClass: "D1Error",
          errorCode: code,
          errorMessage: message,
          elapsedMs: 37,
        });
        expect(JSON.stringify(error.mock.calls)).not.toMatch(
          /synthetic_body|probe@example\.invalid/u,
        );
      } finally {
        clock.mockRestore();
        error.mockRestore();
      }
    },
  );

  it("runs due exports when reconciliation throws, then rejects with the reconciliation failure", async () => {
    maintenance.reconciliation.mockRejectedValueOnce(new Error("reconciliation unavailable"));
    const scheduledExportWork = vi.fn(async () => ({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 0,
      failures: [],
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createProcessorHandler({ scheduledExportWork });

    try {
      await expect(
        handler.scheduled(
          { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
          {
            DB: {
              prepare: vi.fn(() => ({
                bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }),
              })),
            },
          } as unknown as Cloudflare.ProcessorEnv,
        ),
      ).rejects.toThrow("reconciliation unavailable");
      expect(scheduledExportWork).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("retained-reconciliation-failed"));
    } finally {
      error.mockRestore();
    }
  });

  it("does not pass raw reconciliation errors to platform exception logs", async () => {
    maintenance.reconciliation.mockRejectedValueOnce(new Error("synthetic private report text"));
    const emptyResult: D1Result<never> = {
      success: true,
      results: [],
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    };
    const statement = {
      bind: () => statement,
      all: async () => emptyResult,
      run: async () => emptyResult,
    } as unknown as D1PreparedStatement;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        processorWorker.scheduled(
          { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
          {
            DB: { prepare: () => statement },
            REPORTING_DOMAIN: "example.invalid",
            NOTIFICATION_FROM_ADDRESS: "notify@example.invalid",
            APPLICATION_BASE_URL: "https://app.example.invalid",
            ALERT_CHANNEL_APPROVED_HOSTS: "[]",
          } as unknown as Cloudflare.ProcessorEnv,
          { waitUntil: vi.fn() } as unknown as ExecutionContext,
        ),
      ).rejects.toThrow(/^Scheduled processor work failed\.$/u);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("retained-reconciliation-failed"));
      expect(JSON.stringify(error.mock.calls)).not.toContain("synthetic private report text");
    } finally {
      error.mockRestore();
    }
  });

  it("finishes reconciliation and retention before surfacing an export failure", async () => {
    maintenance.retention.mockClear();
    maintenance.reconciliation.mockClear();
    maintenance.replay.mockClear();
    const scheduledExportWork = vi.fn(() => Promise.reject(new Error("export unavailable")));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createProcessorHandler({ scheduledExportWork });

    try {
      await expect(
        handler.scheduled(
          { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
          {
            DB: {
              prepare: vi.fn(() => ({
                bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }),
              })),
            },
          } as unknown as Cloudflare.ProcessorEnv,
        ),
      ).rejects.toThrow("export unavailable");
      expect(maintenance.retention).toHaveBeenCalledOnce();
      expect(maintenance.reconciliation).toHaveBeenCalledOnce();
      expect(maintenance.replay).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("scheduled-exports-failed"));
    } finally {
      error.mockRestore();
    }
  });
});
