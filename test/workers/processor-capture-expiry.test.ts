import { describe, expect, it, vi } from "vitest";

import { createProcessorHandler, INBOUND_CAPTURE_EXPIRY_CRON } from "../../src/workers/processor";

describe("processor inbound capture expiry cron", () => {
  it("runs only the bounded capture-expiry deletion on its dedicated minute trigger", async () => {
    const run = vi.fn(async () => ({ meta: { changes: 2 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn((_sql: string) => ({ bind }));
    const handler = createProcessorHandler();

    await handler.scheduled(
      { cron: INBOUND_CAPTURE_EXPIRY_CRON } as ScheduledController,
      { DB: { prepare } } as unknown as Cloudflare.ProcessorEnv,
    );

    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]?.[0]).toContain("DELETE FROM inbound_capture");
    expect(bind).toHaveBeenCalledWith(expect.any(String), 2048);
  });
});
