import { describe, expect, it, vi } from "vitest";

import { createD1InboundChannelStore } from "../../../src/features/inbound/channel";

describe("inbound receipt observation", () => {
  it("retains the first persisted-copy timestamp and only observes enabled channels", async () => {
    const run = vi.fn(async () => ({ success: true }));
    const bind = vi.fn(() => ({ run }));
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return { bind };
      },
    };
    const store = createD1InboundChannelStore(database as never);

    await store.markReceiptObserved("tenant-a", "2026-08-26T18:28:00.000Z");
    await store.markReceiptObserved("tenant-a", "2026-08-26T18:29:00.000Z");

    const sql = statements[0] ?? "";
    expect(sql).toContain("receipt_observed_at = ?");
    expect(sql).toContain("receipt_verification_state = 'unverified'");
    expect(sql).toContain("receipt_observed_at IS NULL");
    expect(bind).toHaveBeenNthCalledWith(
      1,
      "tenant-a",
      "2026-08-26T18:28:00.000Z",
      "2026-08-26T18:28:00.000Z",
    );
    expect(bind).toHaveBeenNthCalledWith(
      2,
      "tenant-a",
      "2026-08-26T18:29:00.000Z",
      "2026-08-26T18:29:00.000Z",
    );
  });
});
