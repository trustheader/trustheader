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

  const privateDetail = 'synthetic subject and body\n"probe@example.invalid"';
  it.each([
    [
      "named Error",
      Object.assign(new Error(privateDetail), { name: "SyntheticSubject" }),
      "Error",
      "Unexpected processor error.",
    ],
    [
      "long Error",
      new TypeError(privateDetail.repeat(30)),
      "TypeError",
      "Unexpected processor error.",
    ],
    ["non-Error", { body: privateDetail }, "Unknown", "Non-Error value thrown."],
  ])(
    "logs bounded diagnostics without serialising a %s",
    async (_case, failure, errorClass, errorMessage) => {
      retention.mockRejectedValue(failure);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(run()).rejects.toThrow("inbound evidence retention failed");
        const event = error.mock.calls
          .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
          .find((value) => value.event === "inbound-evidence-retention-failed");
        expect(event).toMatchObject({ errorClass, errorMessage, elapsedMs: expect.any(Number) });
        expect(event).not.toHaveProperty("body");
        expect(JSON.stringify([...log.mock.calls, ...error.mock.calls])).not.toMatch(
          /synthetic subject|probe@example\.invalid|SyntheticSubject/u,
        );
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
    },
  );
});
