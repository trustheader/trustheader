import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/usage";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("usage API", () => {
  it("loads the injected usage repository after authenticating the request", async () => {
    const load = vi.fn(() => Promise.resolve(snapshot()));

    const response = await handle(authenticatedRequest(), dependencies(load));

    if (response === null) throw new Error("usage route did not handle its path");
    expect(response.status).toBe(200);
    expect(load).toHaveBeenCalledWith("tenant-for-test", expect.any(Date));
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: { measuredAt: "2026-08-24T00:00:00.000Z" },
    });
  });

  it("does not treat an unregistered repository as an empty usage measurement", async () => {
    const dependenciesWithoutUsage = dependencies(vi.fn());
    delete dependenciesWithoutUsage.usage;
    const response = await handle(authenticatedRequest(), dependenciesWithoutUsage);

    if (response === null) throw new Error("usage route did not handle its path");
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });
});

function authenticatedRequest(): Request {
  return new Request("https://dashboard.example.invalid/api/v1/usage", {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(
  load: ReturnType<typeof vi.fn>,
): Parameters<typeof handle>[1] & { usage?: { load: ReturnType<typeof vi.fn> } | undefined } {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-for-test",
    usage: { load },
  } as never;
}

function snapshot() {
  return {
    measuredAt: "2026-08-24T00:00:00.000Z",
    stores: [],
    largestConsumers: [],
    approximateCost: {
      label: "Approximate monthly storage cost" as const,
      amountUsd: 0,
      assumptions: [],
    },
  };
}
