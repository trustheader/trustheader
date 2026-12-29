import { describe, expect, it, vi } from "vitest";

import { handle, routes } from "../../src/api/modules/managed-records";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("managed-records API", () => {
  it("lists drift and requires explicit confirmation before restore", async () => {
    const overview = vi.fn(() => Promise.resolve({ records: [record()], history: [] }));
    const restore = vi.fn(() => Promise.resolve({ status: "restored", restoredValue: "good" }));
    const context = dependencies({ overview, restore });

    const listed = await handle(request("?policyDomain=example.invalid"), context);
    const unconfirmed = await handle(
      request("/record-key/restore?policyDomain=example.invalid", "POST", {
        confirm: false,
        expectedCurrentValues: ["bad"],
      }),
      context,
    );
    const restored = await handle(
      request("/record-key/restore?policyDomain=example.invalid", "POST", {
        confirm: true,
        expectedCurrentValues: ["bad"],
        operationId: "01K3C000000000000000000001",
      }),
      context,
    );

    expect(routes).toEqual([
      { method: "GET", path: "/api/v1/managed-records", access: "authenticated", handler: handle },
      {
        method: "POST",
        path: "/api/v1/managed-records/:recordKey/restore",
        access: "operator",
        handler: handle,
      },
    ]);
    expect(listed?.status).toBe(200);
    expect(await listed?.json()).toMatchObject({
      data: { policyDomain: "example.invalid", records: [record()], history: [] },
    });
    expect(unconfirmed?.status).toBe(400);
    expect(restored?.status).toBe(200);
    expect(restore).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: "record-key",
        expectedCurrentValues: ["bad"],
        actor: "operator@example.invalid",
        operationId: "01K3C000000000000000000001",
      }),
    );
  });

  it("fails closed without authenticated identity or restoration wiring", async () => {
    const unauthenticated = await handle(
      new Request(
        "https://dashboard.example.invalid/api/v1/managed-records?policyDomain=example.invalid",
      ),
      dependencies(undefined),
    );
    const missing = await handle(request("?policyDomain=example.invalid"), dependencies(undefined));

    expect(unauthenticated?.status).toBe(401);
    expect(missing?.status).toBe(500);
  });
});

function request(path = "", method = "GET", body?: unknown): Request {
  return new Request(`https://dashboard.example.invalid/api/v1/managed-records${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function dependencies(managedRecords: unknown) {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve({ email: "operator@example.invalid", sub: "operator" }),
      ),
    },
    tenantId: "tenant-a",
    managedRecords,
  } as never;
}

function record() {
  return {
    recordKey: "record-key",
    recordKind: "spf",
    recordName: "example.invalid",
    recordType: "TXT",
    management: "unmanaged",
    previous: { state: "present", values: ["good"], observedAt: "2026-08-23T00:00:00.000Z" },
    current: { state: "present", values: ["bad"], observedAt: "2026-08-24T00:00:00.000Z" },
    restore: { available: false, value: "good" },
  };
}
