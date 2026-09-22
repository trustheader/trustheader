import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/retention";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("retention API", () => {
  it("returns the tenant-scoped read-only retention snapshot", async () => {
    const load = vi.fn(() => Promise.resolve(snapshot()));

    const response = await handle(request(), dependencies(load));

    expect(response?.status).toBe(200);
    expect(load).toHaveBeenCalledWith("tenant-for-test", expect.any(Date));
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: { mode: "keep-forever", retentionDays: null },
    });
  });

  it("rejects mutations, query strings, and missing wiring", async () => {
    const post = await handle(request("?days=30", "POST"), dependencies(vi.fn()));
    const query = await handle(request("?days=30"), dependencies(vi.fn()));
    const missing = await handle(request(), dependencies(undefined));

    expect(post?.status).toBe(405);
    expect(post?.headers.get("allow")).toBe("GET");
    expect(query?.status).toBe(400);
    expect(missing?.status).toBe(500);
  });
});

function request(search = "", method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid/api/v1/retention${search}`, {
    method,
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(load: ReturnType<typeof vi.fn> | undefined) {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-for-test",
    retention: load === undefined ? undefined : { load },
  } as never;
}

function snapshot() {
  return {
    measuredAt: "2026-08-24T00:00:00.000Z",
    mode: "keep-forever" as const,
    retentionDays: null,
    stores: [],
  };
}
