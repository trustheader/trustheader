import { describe, expect, it, vi } from "vitest";

import {
  handle,
  type InboundSetupHandlerDependencies,
  setupResponse,
} from "../../src/api/modules/inbound-setup";
import type { InboundChannel, InboundChannelStore } from "../../src/features/inbound/channel";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

const channel: InboundChannel = {
  channelId: "c".repeat(32),
  addressToken: "a".repeat(48),
  optInState: "enabled",
  providerPath: "microsoft-365",
  receiptVerificationState: "unverified",
  enabledAt: "2026-08-26T00:00:00.000Z",
  receiptObservedAt: null,
  updatedAt: "2026-08-26T00:00:00.000Z",
};

describe("inbound setup API", () => {
  it("states unavailable extraction loss before a channel is configured", async () => {
    const store = channelStore({
      load: vi.fn(() => Promise.resolve(null)),
      list: vi.fn(() => Promise.resolve([])),
    });
    const response = await handle(request("/api/v1/inbound/setup"), {
      ...dependencies(store),
      inboundExtractionLoss: {
        read: async () => ({
          window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
          observationState: "unavailable",
          recordedRejections: null,
          byReason: [],
          rejectionShare: null,
        }),
      },
    } as never);

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        extractionLoss: {
          observationState: "unavailable",
          recordedRejections: null,
          rejectionShare: null,
        },
      },
    });
  });

  it("states the body-discard boundary before an address is issued", async () => {
    const store = channelStore({
      load: vi.fn(() => Promise.resolve(null)),
      list: vi.fn(() => Promise.resolve([])),
    });
    const response = await handle(request("/api/v1/inbound/setup"), dependencies(store));

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        enabled: false,
        privacy: "metadata-only-bodies-discarded-before-any-write",
        channels: [],
        receivingRoutes: [],
      },
    });
    expect(store.enable).not.toHaveBeenCalled();
  });

  it("issues an address with an honest unverified receipt state", async () => {
    const store = channelStore({ enable: vi.fn(() => Promise.resolve(channel)) });
    const response = await handle(
      request("/api/v1/inbound/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerPath: "microsoft-365" }),
      }),
      dependencies(store),
    );

    expect(response?.status).toBe(200);
    expect(store.enable).toHaveBeenCalledWith("tenant-a", "microsoft-365", {});
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        enabled: true,
        privacy: "metadata-only-bodies-discarded-before-any-write",
        channels: [
          {
            address: `inbound-${"a".repeat(48)}@reports.example.invalid`,
            providerPath: "microsoft-365",
            receiptVerification: { state: "unverified", receiptObservedAt: null },
          },
        ],
      },
    });
  });

  it("rejects malformed setup input before issuing or changing a channel", async () => {
    const store = channelStore();
    for (const body of [
      "{}",
      JSON.stringify({ providerPath: "unknown" }),
      JSON.stringify({ providerPath: "google-workspace", extra: true }),
    ]) {
      const response = await handle(
        request("/api/v1/inbound/setup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        dependencies(store),
      );
      expect(response?.status).toBe(400);
    }
    expect(store.enable).not.toHaveBeenCalled();
  });

  it("writes a complete tenant-scoped receiving route through the authenticated PATCH", async () => {
    const route = {
      channelId: "c".repeat(32),
      receivingDomain: "tenant.example.invalid",
      expectedMailboxDomains: ["mx.mailbox.example.invalid"],
      approvedGatewayDomains: ["gateway.example.invalid"],
      updatedAt: "2026-09-04T00:00:00.000Z",
    };
    const store = channelStore({ saveReceivingRoute: vi.fn(() => Promise.resolve(route)) });

    const response = await handle(
      request("/api/v1/inbound/setup", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          receivingDomain: "tenant.example.invalid",
          expectedMailboxDomains: ["mx.mailbox.example.invalid"],
          approvedGatewayDomains: ["gateway.example.invalid"],
        }),
      }),
      dependencies(store),
    );

    expect(response?.status).toBe(200);
    expect(store.saveReceivingRoute).toHaveBeenCalledWith("tenant-a", "c".repeat(32), {
      receivingDomain: "tenant.example.invalid",
      expectedMailboxDomains: ["mx.mailbox.example.invalid"],
      approvedGatewayDomains: ["gateway.example.invalid"],
    });
    await expect(response?.json()).resolves.toMatchObject({
      data: { receivingRoute: route },
    });
  });

  it("rejects incomplete or unbounded receiving-route PATCH input without writing", async () => {
    const store = channelStore();
    for (const body of [
      { receivingDomain: "tenant.example.invalid", expectedMailboxDomains: [] },
      {
        receivingDomain: "tenant.example.invalid",
        expectedMailboxDomains: ["mx.mailbox.example.invalid"],
        approvedGatewayDomains: [],
        extra: true,
      },
      {
        receivingDomain: "tenant.example.invalid",
        expectedMailboxDomains: Array.from(
          { length: 17 },
          (_, index) => `mx${index}.example.invalid`,
        ),
        approvedGatewayDomains: [],
      },
    ]) {
      const response = await handle(
        request("/api/v1/inbound/setup", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        dependencies(store),
      );
      expect(response?.status).toBe(400);
    }
    expect(store.saveReceivingRoute).not.toHaveBeenCalled();
  });

  it("reports a recorded receipt without downgrading it to unverified", () => {
    expect(
      setupResponse(
        [
          {
            ...channel,
            receiptVerificationState: "receipt-observed",
            receiptObservedAt: "2026-08-26T00:01:00.000Z",
          },
        ],
        [],
        "reports.example.invalid",
      ),
    ).toMatchObject({ channels: [{ receiptVerification: { state: "receipt-observed" } }] });
  });

  it("requires explicit selection for a route write once more than one channel exists", async () => {
    const second = { ...channel, channelId: "d".repeat(32) };
    const store = channelStore({ list: vi.fn(() => Promise.resolve([channel, second])) });
    const response = await handle(
      request("/api/v1/inbound/setup", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          receivingDomain: "tenant.example.invalid",
          expectedMailboxDomains: ["mx.mailbox.example.invalid"],
          approvedGatewayDomains: [],
        }),
      }),
      dependencies(store),
    );
    expect(response?.status).toBe(409);
    expect(store.saveReceivingRoute).not.toHaveBeenCalled();
  });

  it("returns every channel and never selects a singleton compatibility response from many", () => {
    const second = { ...channel, channelId: "d".repeat(32) };
    expect(setupResponse([channel, second], [], "reports.example.invalid")).toMatchObject({
      channels: [{ channelId: "c".repeat(32) }, { channelId: "d".repeat(32) }],
    });
    expect(setupResponse([channel, second], [], "reports.example.invalid")).not.toHaveProperty(
      "legacyReceivingRoute",
    );
    expect(setupResponse([channel, second], [], "reports.example.invalid")).not.toHaveProperty(
      "channel",
    );
    expect(setupResponse([channel, second], [], "reports.example.invalid")).not.toHaveProperty(
      "receivingRoute",
    );
  });

  it("redacts inbound channel address tokens for viewer role while preserving them for operator and admin", async () => {
    const store = channelStore();

    const viewerResponse = await handle(request("/api/v1/inbound/setup"), {
      ...dependencies(store),
      accessVerification: {
        verifyToken: vi.fn(() =>
          Promise.resolve(
            attachAccessAuthorization(
              { email: "viewer@example.invalid" },
              {
                identityKey: "viewer@example.invalid",
                role: "viewer",
                source: "identity-role",
                bootstrapOpen: false,
              },
            ),
          ),
        ),
      },
    });
    expect(viewerResponse?.status).toBe(200);
    const viewerBody = (await viewerResponse?.json()) as {
      data: { channels: Array<{ address: string }> };
    };
    expect(viewerBody.data.channels[0]?.address).toBe("inbound-[redacted]@reports.example.invalid");
    expect(viewerBody.data.channels[0]?.address).not.toContain(channel.addressToken);

    for (const role of ["operator", "admin"] as const) {
      const privilegedResponse = await handle(request("/api/v1/inbound/setup"), {
        ...dependencies(store),
        accessVerification: {
          verifyToken: vi.fn(() =>
            Promise.resolve(
              attachAccessAuthorization(
                { email: `${role}@example.invalid` },
                {
                  identityKey: `${role}@example.invalid`,
                  role,
                  source: "identity-role",
                  bootstrapOpen: false,
                },
              ),
            ),
          ),
        },
      });
      expect(privilegedResponse?.status).toBe(200);
      await expect(privilegedResponse?.json()).resolves.toMatchObject({
        data: {
          channels: [{ address: `inbound-${channel.addressToken}@reports.example.invalid` }],
        },
      });
    }
  });
});

function channelStore(overrides: Partial<InboundChannelStore> = {}) {
  return {
    load: vi.fn(() => Promise.resolve(channel)),
    list: vi.fn(() => Promise.resolve([channel])),
    listReceivingRoutes: vi.fn(() => Promise.resolve([])),
    enable: vi.fn(() => Promise.resolve(channel)),
    markReceiptObserved: vi.fn(() => Promise.resolve()),
    saveReceivingRoute: vi.fn(() => Promise.resolve(null)),
    ...overrides,
  } as unknown as InboundChannelStore & {
    readonly load: ReturnType<typeof vi.fn>;
    readonly enable: ReturnType<typeof vi.fn>;
  };
}

function dependencies(
  inboundChannel: InboundChannelStore,
): ApiHandlerDependencies & InboundSetupHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    reports: {} as ApiHandlerDependencies["reports"],
    inboundChannel,
    reportingDomain: "reports.example.invalid",
  };
}

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", "verified-by-test-double");
  return new Request(`https://dashboard.example.invalid${path}`, { ...init, headers });
}
