import { describe, expect, it, vi } from "vitest";

import { handle, type InboundPostureApiDependencies } from "../../src/api/modules/inbound-posture";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound posture API", () => {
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
  bias: "policy-and-authentication-survival",
  rejectionBoundary: "before-worker",
  fullFlowDenominator: "unavailable",
  lossRate: "unavailable",
};

function dependencies(
  list: InboundPostureApiDependencies["inboundPosture"] extends infer _Store
    ? (tenantId: string) => Promise<readonly never[]>
    : never,
): InboundPostureApiDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "viewer" })),
    },
    tenantId: "tenant-a",
    inboundPosture: { list },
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
