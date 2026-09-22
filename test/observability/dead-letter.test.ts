import { describe, expect, it, vi } from "vitest";

import { emitTerminalDeadLetterFailure, TERMINAL_DLQ_FAILURE_EVENT } from "../../src/observability";

describe("terminal dead-letter recording signal", () => {
  it("locates the surviving global archive without inventing tenant ownership", () => {
    const r2Key = "raw/unknown/2026-08-24/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml";
    const sink = { error: vi.fn() };

    emitTerminalDeadLetterFailure({ r2Key, deliveryAttempts: 5 }, sink);

    expect(sink.error).toHaveBeenCalledOnce();
    const record = JSON.parse(String(sink.error.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(record).toMatchObject({
      level: "error",
      event: TERMINAL_DLQ_FAILURE_EVENT,
      worker: "processor",
      correlationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      archiveKey: r2Key,
      attempts: 5,
    });
    expect(JSON.stringify(record)).not.toContain("tenant");
    expect(JSON.stringify(record)).not.toContain("envelope");
  });
});
