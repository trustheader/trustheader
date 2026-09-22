import { describe, expect, it, vi } from "vitest";

import {
  channelCeilingKey,
  createDurableChatChannelCeiling,
  type ChatChannelCeiling,
} from "../../../src/alerting/channels/channel-ceiling";
import { createAlertChannelDelivery as createBaseAlertChannelDelivery } from "../../../src/alerting/channels";
import type { AlertDispatchRequest } from "../../../src/alerting/engine";

const approvedExternalHosts = new Set(["hooks.example.com"]);

function createAlertChannelDelivery(
  options: Omit<Parameters<typeof createBaseAlertChannelDelivery>[0], "approvedExternalHosts">,
) {
  return createBaseAlertChannelDelivery({ ...options, approvedExternalHosts });
}

const event: AlertDispatchRequest = {
  tenantId: "default",
  ruleId: 1,
  ruleType: "synthetic",
  eventKey: "event-1",
  policyDomain: "example.invalid",
  eventType: "condition",
  severity: "critical",
  detail: null,
  delivery: "immediate",
  channelIds: ["primary"],
  dedupeWindowSeconds: 60,
};

describe("durable chat channel ceiling", () => {
  it("uses a stable length-delimited key that cannot collide on channel text", () => {
    expect(channelCeilingKey("primary")).toBe("alert-chat-ceiling:v1:7:primary");
    expect(channelCeilingKey("a:b")).not.toBe(channelCeilingKey("a"));
    expect(channelCeilingKey("a:b")).not.toBe(channelCeilingKey("a:b:"));
  });

  it("confirms a granted claim before allowing a send", async () => {
    const coordinator = {
      claimEvent: vi.fn(() =>
        Promise.resolve({
          claimed: true,
          claimToken: "claim-1",
          suppressedUntil: null,
        }),
      ),
      confirmEvent: vi.fn(() => Promise.resolve(true)),
      releaseClaim: vi.fn(() => Promise.resolve(true)),
    };
    const ceiling = createDurableChatChannelCeiling(coordinator);

    await expect(ceiling.reserve("primary", 60_000)).resolves.toBe(true);
    expect(coordinator.claimEvent).toHaveBeenCalledWith("alert-chat-ceiling:v1:7:primary", 60_000);
    expect(coordinator.confirmEvent).toHaveBeenCalledWith(
      "alert-chat-ceiling:v1:7:primary",
      "claim-1",
    );
    expect(coordinator.releaseClaim).not.toHaveBeenCalled();
  });

  it("reports a suppressed claim without confirming it", async () => {
    const coordinator = {
      claimEvent: vi.fn(() =>
        Promise.resolve({
          claimed: false,
          claimToken: null,
          suppressedUntil: Date.now() + 60_000,
        }),
      ),
      confirmEvent: vi.fn(() => Promise.resolve(true)),
      releaseClaim: vi.fn(() => Promise.resolve(true)),
    };
    const ceiling = createDurableChatChannelCeiling(coordinator);

    await expect(ceiling.reserve("primary", 60_000)).resolves.toBe(false);
    expect(coordinator.confirmEvent).not.toHaveBeenCalled();
  });

  it("fails closed when the claim cannot be confirmed", async () => {
    const coordinator = {
      claimEvent: vi.fn(() =>
        Promise.resolve({
          claimed: true,
          claimToken: "claim-1",
          suppressedUntil: null,
        }),
      ),
      confirmEvent: vi.fn(() => Promise.resolve(false)),
      releaseClaim: vi.fn(() => Promise.resolve(true)),
    };
    const ceiling = createDurableChatChannelCeiling(coordinator);

    await expect(ceiling.reserve("primary", 60_000)).rejects.toThrow("could not be confirmed");
    expect(coordinator.releaseClaim).toHaveBeenCalledWith(
      "alert-chat-ceiling:v1:7:primary",
      "claim-1",
    );
  });

  it("returns a truthful suppressed adapter result without attempting delivery", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const reserve = vi.fn(() => Promise.resolve(false));
    const chatCeiling: ChatChannelCeiling = { reserve };
    const delivery = createAlertChannelDelivery({
      channels: {
        find: () =>
          Promise.resolve({
            channelId: "primary",
            kind: "slack" as const,
            enabled: true,
            target: "https://hooks.example.com/incoming",
          }),
      },
      email: { send: () => Promise.reject(new Error("must not send email")) },
      emailFrom: "alerts@example.invalid",
      request,
      chatCeiling,
      rateLimit: { maxPerWindow: 10, windowMs: 60_000 },
    });

    await expect(delivery.deliver("primary", event, { eventId: 7 })).resolves.toEqual({
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Slack notifications are rate limited; retry will be coordinated.",
    });
    expect(request).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledWith("primary", 60_000);
  });

  it("does not consume another durable reservation after local damping rejects", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const reserve = vi.fn(() => Promise.resolve(true));
    const delivery = createAlertChannelDelivery({
      channels: {
        find: () =>
          Promise.resolve({
            channelId: "primary",
            kind: "slack" as const,
            enabled: true,
            target: "https://hooks.example.com/incoming",
          }),
      },
      email: { send: () => Promise.reject(new Error("must not send email")) },
      emailFrom: "alerts@example.invalid",
      request,
      chatCeiling: { reserve },
      rateLimit: { maxPerWindow: 1, windowMs: 60_000 },
      now: () => new Date("2026-08-20T12:00:00.000Z"),
    });

    await expect(delivery.deliver("primary", event, { eventId: 8 })).resolves.toMatchObject({
      outcome: "delivered",
    });
    await expect(delivery.deliver("primary", event, { eventId: 8 })).resolves.toEqual({
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Slack notifications are rate limited; retry will be coordinated.",
    });

    expect(reserve).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it("fails chat delivery permanently when the durable ceiling is not configured", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const delivery = createAlertChannelDelivery({
      channels: {
        find: () =>
          Promise.resolve({
            channelId: "primary",
            kind: "slack" as const,
            enabled: true,
            target: "https://hooks.example.com/incoming",
          }),
      },
      email: { send: () => Promise.reject(new Error("must not send email")) },
      emailFrom: "alerts@example.invalid",
      request,
    });

    await expect(delivery.deliver("primary", event, { eventId: 8 })).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail:
        "Slack notifications are disabled because the durable rate ceiling is not configured.",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("retries a transient durable ceiling failure without consuming local capacity", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const reserve = vi
      .fn<ChatChannelCeiling["reserve"]>()
      .mockRejectedValueOnce(new Error("coordinator unavailable"))
      .mockResolvedValueOnce(true);
    const delivery = createAlertChannelDelivery({
      channels: {
        find: () =>
          Promise.resolve({
            channelId: "primary",
            kind: "slack" as const,
            enabled: true,
            target: "https://hooks.example.com/incoming",
          }),
      },
      email: { send: () => Promise.reject(new Error("must not send email")) },
      emailFrom: "alerts@example.invalid",
      request,
      chatCeiling: { reserve },
      rateLimit: { maxPerWindow: 1, windowMs: 60_000 },
      now: () => new Date("2026-08-20T12:00:00.000Z"),
    });

    await expect(delivery.deliver("primary", event, { eventId: 9 })).resolves.toEqual({
      outcome: "retryable-failure",
      statusCode: null,
      detail:
        "Slack notifications are deferred because the durable rate ceiling is unavailable; retry will be coordinated.",
    });
    await expect(delivery.deliver("primary", event, { eventId: 9 })).resolves.toMatchObject({
      outcome: "delivered",
    });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
