import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/compliance-evidence";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("compliance evidence API", () => {
  it("builds an authenticated pack at the caller's explicit point in time", async () => {
    const load = vi.fn(() => Promise.resolve({ domains: [] }));
    const response = await handle(
      authenticatedRequest("?at=2026-08-24T19%3A30%3A00.000Z"),
      dependencies(load),
    );

    expect(response?.status).toBe(200);
    expect(load).toHaveBeenCalledWith("tenant-for-test", new Date("2026-08-24T19:30:00.000Z"));
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        schemaVersion: "compliance-evidence.v1",
        chosenAt: "2026-08-24T19:30:00.000Z",
      },
    });
  });

  it("rejects ambiguous or malformed evidence points", async () => {
    const load = vi.fn();
    const duplicate = await handle(
      authenticatedRequest("?at=2026-08-24T19%3A30%3A00.000Z&at=2026-08-24T19%3A30%3A00.000Z"),
      dependencies(load),
    );
    const malformed = await handle(authenticatedRequest("?at=yesterday"), dependencies(load));
    const future = await handle(
      authenticatedRequest("?at=2099-01-01T00%3A00%3A00.000Z"),
      dependencies(load),
    );

    expect(duplicate?.status).toBe(400);
    expect(malformed?.status).toBe(400);
    expect(future?.status).toBe(400);
    expect(load).not.toHaveBeenCalled();
  });
});

function authenticatedRequest(search = ""): Request {
  return new Request(`https://dashboard.example.invalid/api/v1/compliance-evidence${search}`, {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(load: ReturnType<typeof vi.fn>) {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-for-test",
    reports: {},
    complianceEvidence: { load },
  } as never;
}
