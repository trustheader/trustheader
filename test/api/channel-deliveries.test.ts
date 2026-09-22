import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/channel-deliveries";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("channel deliveries API", () => {
  it("returns a bounded per-channel attempt chain with masked header metadata", async () => {
    const list = vi.fn(() =>
      Promise.resolve({
        channels: [
          {
            channelId: "primary",
            kind: "webhook" as const,
            headers: [{ name: "authorization", maskedValue: "••••••••" }],
            deliveries: [
              {
                idempotencyKey: "event:41:channel:primary",
                state: "retrying" as const,
                attempts: [
                  {
                    attemptId: "attempt-1",
                    attemptNumber: 1,
                    at: "2026-08-24T20:00:00.000Z",
                    outcome: "retryable-failure" as const,
                    statusCode: 503,
                    detail: "Channel returned HTTP 503.",
                  },
                ],
              },
            ],
          },
        ],
        retryScheduleSeconds: [0, 5, 10],
      }),
    );

    const response = await handle(
      authenticatedRequest("/api/v1/channel-deliveries?limit=50"),
      dependencies({ list }),
    );

    if (response === null) throw new Error("channel deliveries route did not handle its path");
    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledWith("tenant-for-test", 50);
    const body = await response.json();
    expect(body).toMatchObject({ status: "ok", data: { retryScheduleSeconds: [0, 5, 10] } });
    expect(JSON.stringify(body)).not.toContain("test-only-value");
  });

  it("replaces webhook custom headers but returns masks only", async () => {
    const replaceHeaders = vi.fn(() =>
      Promise.resolve([
        { name: "authorization", maskedValue: "••••••••" },
        { name: "x-runbook", maskedValue: "••••••••" },
      ]),
    );
    const response = await handle(
      authenticatedRequest("/api/v1/channel-deliveries/primary/headers", {
        method: "PUT",
        body: JSON.stringify({
          headers: [
            { name: "Authorization", value: "Bearer test-only-value" },
            { name: "X-Runbook", value: "test-only-runbook" },
          ],
        }),
        headers: { "content-type": "application/json" },
      }),
      dependencies({ replaceHeaders }),
    );

    if (response === null) throw new Error("custom headers route did not handle its path");
    expect(response.status).toBe(200);
    expect(replaceHeaders).toHaveBeenCalledWith("tenant-for-test", "primary", [
      { name: "authorization", value: "Bearer test-only-value" },
      { name: "x-runbook", value: "test-only-runbook" },
    ]);
    expect(JSON.stringify(await response.json())).not.toContain("test-only");
  });
});

function authenticatedRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", "verified-by-test-double");
  return new Request(`https://dashboard.example.invalid${path}`, { ...init, headers });
}

function dependencies(channelDeliveries: Record<string, unknown>): Parameters<typeof handle>[1] {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-for-test",
    channelDeliveries,
  } as never;
}
