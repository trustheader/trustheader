import { describe, expect, it, vi } from "vitest";

import { handle, isDemoModeEnabled, routes } from "../../src/api/modules/instance";
import { attachAccessAuthorization } from "../../src/security/roles";
import { SELFHOST_CAPABILITIES } from "../../src/shared/instance-capabilities";

describe("instance API", () => {
  it.each([
    ["true", true],
    [" true ", true],
    ["TRUE", false],
    ["1", false],
    ["false", false],
    [undefined, false],
  ])("parses DEMO_MODE=%s without an implicit truthy state", (value, expected) => {
    expect(isDemoModeEnabled(value)).toBe(expected);
  });

  it("registers one authenticated read and reports demo mode without tenant details", async () => {
    const response = await handle(request("/api/v1/instance"), dependencies("true"));

    expect(routes).toEqual([
      { method: "GET", path: "/api/v1/instance", access: "authenticated", handler: handle },
    ]);
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { demoMode: true },
    });
  });

  it("includes capabilities when the deployment reports a restricted capability set", async () => {
    const response = await handle(
      request("/api/v1/instance"),
      dependencies("false", SELFHOST_CAPABILITIES),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { demoMode: false, capabilities: SELFHOST_CAPABILITIES },
    });
  });

  it("requires an authenticated Access request", async () => {
    const response = await handle(
      new Request("https://dashboard.example.invalid/api/v1/instance"),
      dependencies("true"),
    );

    expect(response?.status).toBe(401);
  });

  it("rejects unsupported request shapes and ignores other routes", async () => {
    expect((await handle(request("/api/v1/instance", "POST"), dependencies("true")))?.status).toBe(
      405,
    );
    expect(
      (await handle(request("/api/v1/instance?extra=true"), dependencies("true")))?.status,
    ).toBe(400);
    await expect(handle(request("/api/v1/other"), dependencies("true"))).resolves.toBeNull();
  });
});

function request(path: string, method = "GET") {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(demoMode?: string, capabilities?: typeof SELFHOST_CAPABILITIES) {
  const authorization = {
    identityKey: "viewer@example.invalid",
    role: "viewer" as const,
    source: "identity-role" as const,
    bootstrapOpen: false,
  };
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: vi.fn(async () =>
        attachAccessAuthorization({ email: authorization.identityKey }, authorization),
      ),
    },
    tenantId: "demo",
    reports: {},
    demoMode,
    ...(capabilities === undefined ? {} : { capabilities }),
  } as never;
}
