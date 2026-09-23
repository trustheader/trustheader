import { expect, it, vi } from "vitest";
import { createProcessorHandler } from "../../src/workers/processor";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("../../src/ingest/inbound/capture", () => ({
  createD1InboundCaptureStore: vi.fn(),
  expireInboundCaptureRecords: async () => {
    calls.push("capture");
    return 0;
  },
}));
vi.mock("../../src/storage/inbound-retention", () => ({
  createD1InboundEvidenceRetentionDatabase: vi.fn(),
  runInboundEvidenceRetention: async () => {
    calls.push("retention");
    return { deleted: 0 };
  },
}));
vi.mock("../../src/maintenance/reconcile/production", () => ({
  RETAINED_RECONCILIATION_CRON: "*/5 * * * *",
  runRetainedReconciliation: async () => {
    calls.push("reconcile");
    return { failed: 0 };
  },
}));
vi.mock("../../src/storage/pre-resolution-replay", () => ({
  replayPreResolutionArchives: async () => {
    calls.push("replay");
    throw new Error("replay unavailable");
  },
}));

it("runs replay after retained reconciliation without letting its failure fail the existing cron", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      createProcessorHandler({
        scheduledExportWork: async () => ({
          tenants: 0,
          results: {},
          skippedInvalid: 0,
          skippedNotDue: 0,
          failures: [],
        }),
      }).scheduled({ cron: "*/5 * * * *" } as ScheduledController, {} as Cloudflare.ProcessorEnv),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["capture", "retention", "reconcile", "replay"]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("pre-resolution-replay-failed"));
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});
