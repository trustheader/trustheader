import { describe, expect, it, vi } from "vitest";

import { handle, type InboundPostureApiDependencies } from "../../src/api/modules/inbound-posture";
import { routeApiV1Request } from "../../src/api/routes";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound posture API", () => {
  it("carries a partial extraction-loss observation through the main API router", async () => {
    const read = vi.fn(async (_tenantId: string, window: { start: string; end: string }) => ({
      window,
      observationState: "partial" as const,
      recordedRejections: 2,
      byReason: [{ reason: "inbound-header-bytes-exceeded" as const, count: 2 }],
      rejectionShare: null,
    }));
    const response = await routeApiV1Request(request(), routedDependencies(read));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        extractionLoss: {
          window: {
            start: "2026-08-01T12:34:00.000Z",
            end: "2026-08-31T12:34:00.000Z",
          },
          observationState: "partial",
          recordedRejections: 2,
          byReason: [{ reason: "inbound-header-bytes-exceeded", count: 2 }],
          rejectionShare: null,
        },
      },
    });
    expect(read).toHaveBeenCalledWith("tenant-a", {
      start: "2026-08-01T12:34:00.000Z",
      end: "2026-08-31T12:34:00.000Z",
    });
  });

  it("states that extraction loss is unavailable when no counter observation exists", async () => {
    const response = await handle(request(), {
      ...dependencies(vi.fn(() => Promise.resolve([]))),
      inboundExtractionLoss: {
        read: async () => ({
          window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
          observationState: "unavailable",
          recordedRejections: null,
          byReason: [],
          rejectionShare: null,
        }),
      },
    });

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

  it("returns only the authenticated tenant's posture projection", async () => {
    const list = vi.fn(() => Promise.resolve([]));
    const response = await handle(request(), dependencies(list));

    expect(response?.status).toBe(200);
    expect(list).toHaveBeenCalledWith("tenant-a");
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: { postures: [], coverage: coverageDisclosure },
    });
  });

  it("rejects query input and bodies before reading posture", async () => {
    const list = vi.fn(() => Promise.resolve([]));
    const deps = dependencies(list);

    expect((await handle(request("?tenantId=tenant-b"), deps))?.status).toBe(400);
    expect((await handle(request("", "POST", "{}"), deps))?.status).toBe(405);
    expect(list).not.toHaveBeenCalled();
  });

  it("does not handle an adjacent route", async () => {
    await expect(
      handle(
        new Request("https://dashboard.example.invalid/api/v1/inbound/posture-extra"),
        dependencies(vi.fn(() => Promise.resolve([]))),
      ),
    ).resolves.toBeNull();
  });
});

const coverageDisclosure = {
  scope: "observed-copies-only",
  completeness: "incomplete",
  bias: "carried-sealed-chain-survival",
  rejectionBoundary: "before-worker",
  fullFlowDenominator: "unavailable",
  lossRate: "unavailable",
};

function dependencies(
  list: InboundPostureApiDependencies["inboundPosture"] extends infer _Store
    ? (tenantId: string) => Promise<readonly never[]>
    : never,
): InboundPostureApiDependencies & {
  accessVerification: NonNullable<InboundPostureApiDependencies["accessVerification"]>;
} {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "viewer" })),
    },
    tenantId: "tenant-a",
    inboundPosture: { list },
  };
}

function routedDependencies(
  read: NonNullable<ApiHandlerDependencies["inboundExtractionLoss"]>["read"],
): ApiHandlerDependencies {
  return {
    ...dependencies(vi.fn(() => Promise.resolve([]))),
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "viewer" })),
    },
    reports: {
      listReports: async () => [],
      findReport: async () => null,
    },
    inboundExtractionLoss: { read },
    now: () => new Date("2026-08-31T12:34:56.789Z"),
  };
}

function request(query = "", method = "GET", body?: string): Request {
  return new Request(`https://dashboard.example.invalid/api/v1/inbound/posture${query}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}
