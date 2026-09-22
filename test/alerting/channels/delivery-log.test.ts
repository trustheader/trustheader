import { describe, expect, it, vi } from "vitest";

import { createChannelDeliveryLogStore } from "../../../src/alerting/channels/delivery-log";

describe("webhook channel delivery log store", () => {
  it("groups a bounded tenant-scoped attempt chain and masks stored header values", async () => {
    const all = vi
      .fn()
      .mockResolvedValueOnce([
        {
          tenant_id: "tenant-a",
          channel_id: "primary",
          kind: "webhook",
          custom_headers_json: '[{"name":"authorization","value":"Bearer test-only-secret"}]',
        },
      ])
      .mockResolvedValueOnce([
        attemptRow(2, "2026-08-24T20:00:05.000Z"),
        attemptRow(1, "2026-08-24T20:00:00.000Z"),
      ]);
    const store = createChannelDeliveryLogStore({ all, first: vi.fn() });

    const snapshot = await store.list("tenant-a", 50);
    expect(snapshot).toEqual({
      retryScheduleSeconds: [0, 5, 10],
      channels: [
        {
          channelId: "primary",
          kind: "webhook",
          headers: [{ name: "authorization", maskedValue: "••••••••" }],
          deliveries: [
            {
              idempotencyKey: "event:41:channel:primary",
              state: "retrying",
              attempts: [
                expect.objectContaining({ attemptNumber: 1 }),
                expect.objectContaining({ attemptNumber: 2 }),
              ],
            },
          ],
        },
      ],
    });
    expect(all.mock.calls[1]?.[0]).toMatchObject({ params: ["tenant-a", 50] });
    expect(JSON.stringify(snapshot)).not.toContain("test-only-secret");
  });

  it("stores the canonical replacement but returns masks only", async () => {
    const first = vi.fn((query) =>
      Promise.resolve({
        tenant_id: "tenant-a",
        channel_id: "primary",
        custom_headers_json: String(query.params[2]),
      }),
    );
    const store = createChannelDeliveryLogStore({ all: vi.fn(), first });

    await expect(
      store.replaceHeaders("tenant-a", "primary", [
        { name: "X-Runbook", value: "test-only-secret" },
      ]),
    ).resolves.toEqual([{ name: "x-runbook", maskedValue: "••••••••" }]);
    expect(first.mock.calls[0]?.[0].params[2]).toBe(
      '[{"name":"x-runbook","value":"test-only-secret"}]',
    );
  });
});

function attemptRow(attemptNumber: number, at: string) {
  return {
    tenant_id: "tenant-a",
    attempt_id: `attempt-${String(attemptNumber)}`,
    event_id: 41,
    digest_id: null,
    channel_id: "primary",
    attempt_number: attemptNumber,
    at,
    outcome: "retryable-failure",
    status_code: 503,
    detail: "Channel returned HTTP 503.",
    idempotency_key: "event:41:channel:primary",
  };
}
