import { describe, expect, it, vi } from "vitest";
import { createProcessorHandler } from "../../src/workers/processor";

const retention = vi.hoisted(() => vi.fn());
vi.mock("../../src/ingest/inbound/capture", () => ({
  createD1InboundCaptureStore: vi.fn(),
  expireInboundCaptureRecords: async () => 0,
}));
vi.mock("../../src/storage/inbound-retention", () => ({
  createD1InboundEvidenceRetentionDatabase: vi.fn(),
  runInboundEvidenceRetention: retention,
}));
vi.mock("../../src/maintenance/reconcile/production", () => ({
  RETAINED_RECONCILIATION_CRON: "*/5 * * * *",
  runRetainedReconciliation: async () => ({ failed: 0 }),
}));
vi.mock("../../src/storage/pre-resolution-replay", () => ({
  replayPreResolutionArchives: async () => ({}),
}));

const run = () =>
  createProcessorHandler({
    scheduledExportWork: async () => ({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 0,
      failures: [],
    }),
  }).scheduled({ cron: "*/5 * * * *" } as ScheduledController, {} as Cloudflare.ProcessorEnv);

describe("scheduled inbound evidence retention", () => {
  it("records direct deletion completion metrics", async () => {
    retention.mockResolvedValue({ deleted: 1, correspondentsDeleted: 1, eligibleAfter: 0 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(run()).resolves.toBeUndefined();
      const completion = log.mock.calls
        .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
        .find((value) => value.event === "inbound-evidence-retention-completed");
      expect(completion).toMatchObject({ deleted: 1, correspondentsDeleted: 1, eligibleAfter: 0 });
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [new Error('D1 mutation invalid\n"detail"'), 'D1 mutation invalid\n"detail"'],
    [new Error("x".repeat(300)), "x".repeat(240)],
    [{ body: "not an Error; do not serialize" }, "unknown"],
  ])(
    "logs bounded JSON error detail without serializing the thrown object",
    async (failure, message) => {
      retention.mockRejectedValue(failure);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(run()).rejects.toThrow("inbound evidence retention failed");
        const event = error.mock.calls
          .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
          .find((value) => value.event === "inbound-evidence-retention-failed");
        expect(event?.error).toBe(message);
        expect(event).not.toHaveProperty("body");
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
    },
  );
});
