import { describe, expect, it, vi } from "vitest";

import {
  createInboundCaptureWindowStore,
  type InboundCaptureWindowDatabase,
  type InboundCaptureWindowMutation,
} from "../../../src/features/inbound/capture-window";

describe("inbound capture window", () => {
  it("opens a server-timed bounded window with one atomic retire-and-insert batch", async () => {
    const database = captureWindowDatabase([
      { changes: 1 },
      {
        changes: 1,
        results: [
          {
            opened_at: "2026-09-08T12:00:00.000Z",
            expires_at: "2026-09-08T12:01:00.000Z",
          },
        ],
      },
    ]);
    const store = createInboundCaptureWindowStore(database);

    await expect(
      store.open({
        tenantId: "tenant-a",
        openedBy: "operator@example.invalid",
        durationSeconds: 60,
        now: new Date("2026-09-08T12:00:00.000Z"),
      }),
    ).resolves.toEqual({
      state: "active",
      openedAt: "2026-09-08T12:00:00.000Z",
      expiresAt: "2026-09-08T12:01:00.000Z",
    });

    expect(database.batch).toHaveBeenCalledOnce();
    const commands = vi.mocked(database.batch).mock.calls[0]?.[0] ?? [];
    expect(commands).toHaveLength(2);
    expect(commands[0]?.sql).toContain("retired_at IS NULL");
    expect(commands[0]?.sql).toContain("SET retired_at = strftime");
    expect(commands[0]?.sql).toContain("expires_at <= strftime");
    expect(commands[1]?.sql).toContain("INSERT INTO inbound_capture_window");
    expect(commands[1]?.sql).toContain("NOT EXISTS");
    expect(commands[1]?.sql).toContain("RETURNING");
    expect(commands[0]?.params).toEqual(["tenant-a"]);
    expect(commands[1]?.params).toEqual([
      "tenant-a",
      "2026-09-08T12:00:00.000Z",
      "2026-09-08T12:01:00.000Z",
      "operator@example.invalid",
      "tenant-a",
    ]);
  });

  it("returns conflict without mutating a live window", async () => {
    const database = captureWindowDatabase([{ changes: 0 }, { changes: 0, results: [] }]);
    const store = createInboundCaptureWindowStore(database);

    await expect(
      store.open({
        tenantId: "tenant-a",
        openedBy: "operator@example.invalid",
        durationSeconds: 60,
        now: new Date("2026-09-08T12:00:00.000Z"),
      }),
    ).resolves.toEqual({ state: "conflict" });
  });

  it("does not activate capture when the database lookup is unavailable", async () => {
    const database = captureWindowDatabase([]);
    vi.mocked(database.first).mockRejectedValueOnce(new Error("unavailable"));
    const store = createInboundCaptureWindowStore(database);

    await expect(store.active("tenant-a", new Date("2026-09-08T12:00:00.000Z"))).rejects.toThrow(
      "unavailable",
    );
  });

  it("rejects duration outside the exact integer one-hour contract before storage", async () => {
    const database = captureWindowDatabase([]);
    const store = createInboundCaptureWindowStore(database);

    for (const durationSeconds of [0, 3601, 1.5, Number.NaN]) {
      await expect(
        store.open({
          tenantId: "tenant-a",
          openedBy: "operator@example.invalid",
          durationSeconds,
          now: new Date("2026-09-08T12:00:00.000Z"),
        }),
      ).rejects.toThrow("inbound capture duration is invalid");
    }
    expect(database.batch).not.toHaveBeenCalled();
  });

  it("uses an insert-select predicate to reject a capture delayed past expiry", async () => {
    const database = captureWindowDatabase([{ changes: 0 }]);
    const store = createInboundCaptureWindowStore(database);

    await expect(
      store.allowsPersistence({
        tenantId: "tenant-a",
        capturedAt: "2026-09-08T12:00:30.000Z",
        expiresAt: "2026-09-08T12:01:00.000Z",
      }),
    ).resolves.toBe(false);

    expect(database.first).toHaveBeenCalledOnce();
    const command = vi.mocked(database.first).mock.calls[0]?.[0];
    expect(command?.sql).toContain("SELECT 1");
    expect(command?.sql).toContain("opened_at <= ?");
    expect(command?.sql).toContain("expires_at = ?");
    expect(command?.sql).toContain("expires_at > strftime");
    expect(command?.sql).toContain("retired_at IS NULL");
  });

  it.each([
    {
      label: "reports deferral when a capped batch leaves an old row",
      deleted: 500,
      remaining: { present: 1 },
      expected: { deleted: 500, deferred: true },
    },
    {
      label: "reports no deferral when the old rows are exhausted",
      deleted: 17,
      remaining: null,
      expected: { deleted: 17, deferred: false },
    },
  ])("$label", async ({ deleted, remaining, expected }) => {
    const database = captureWindowDatabase([]);
    vi.mocked(database.run).mockResolvedValueOnce({ changes: deleted });
    vi.mocked(database.first).mockResolvedValueOnce(remaining);
    const store = createInboundCaptureWindowStore(database);

    await expect(store.purgeRetainedBefore(new Date("2026-08-08T12:00:00.000Z"))).resolves.toEqual(
      expected,
    );
    const command = vi.mocked(database.run).mock.calls[0]?.[0];
    expect(command?.sql).toContain("ORDER BY opened_at ASC, id ASC");
    expect(command?.sql).toContain("LIMIT ?");
    expect(command?.params).toEqual(["2026-08-08T12:00:00.000Z", 500]);
    const existenceQuery = vi.mocked(database.first).mock.calls[0]?.[0];
    expect(existenceQuery?.sql).toContain("SELECT 1");
    expect(existenceQuery?.sql).toContain("opened_at < ?");
    expect(existenceQuery?.sql).toContain("LIMIT 1");
    expect(existenceQuery?.params).toEqual(["2026-08-08T12:00:00.000Z"]);
    await expect(
      store.purgeRetainedBefore(new Date("2026-08-08T12:00:00.000Z"), 501),
    ).rejects.toThrow("inbound capture retention limit is invalid");
  });
});

function captureWindowDatabase(
  results: readonly InboundCaptureWindowMutation[],
): InboundCaptureWindowDatabase {
  return {
    batch: vi.fn(async () => results),
    first: vi.fn(async () => null),
    run: vi.fn(async () => ({ changes: 0 })),
  };
}
