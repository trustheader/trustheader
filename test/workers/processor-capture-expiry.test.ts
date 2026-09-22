import { describe, expect, it, vi } from "vitest";

import { RETAINED_RECONCILIATION_CRON } from "../../src/maintenance/reconcile/production";
import { createProcessorHandler } from "../../src/workers/processor";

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
    const handler = createProcessorHandler();

    await handler.scheduled(
      { cron: RETAINED_RECONCILIATION_CRON } as ScheduledController,
      { DB: { prepare } } as unknown as Cloudflare.ProcessorEnv,
    );

    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]?.[0]).toContain("DELETE FROM inbound_capture");
    expect(bind).toHaveBeenCalledWith(expect.any(String), 2048);
  });

  it("continues independent maintenance when capture expiry fails, then rejects with capture failure", async () => {
    maintenance.retention.mockClear();
    maintenance.reconciliation.mockClear();
    maintenance.replay.mockClear();
    const prepare = vi.fn(() => {
      throw new Error("capture purge unavailable");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createProcessorHandler();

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
      expect(error).toHaveBeenCalledWith(expect.stringContaining("inbound-capture-expiry-failed"));
    } finally {
      error.mockRestore();
    }
  });
});
