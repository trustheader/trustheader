import { describe, expect, it } from "vitest";

import { API_V1_ROUTES, routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { AccessRole } from "../../src/security/roles";

import { CHANGE_ACCESS as ACCESS } from "./route-access";

const changingRoutes = API_V1_ROUTES.filter((route) => route.method !== "GET");

describe("who may use each changing API route", () => {
  it("names every changing route, and no route that does not exist", () => {
    expect(changingRoutes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      Object.keys(ACCESS).sort(),
    );
  });

  it.each(Object.entries(ACCESS))("%s is for %s", async (key, access) => {
    expect(await refused(key, "viewer")).toBe(true);
    expect(await refused(key, "operator")).toBe(access === "admin");
    expect(await refused(key, "admin")).toBe(false);
  });
});

/** Sends the request through the router; only the role decides whether the answer is 403. */
async function refused(key: string, role: AccessRole): Promise<boolean> {
  const [method = "", path = ""] = key.split(" ");
  const url = `https://dashboard.example.invalid${path
    .replace(":domain", "example.invalid")
    .replace(":sourceIp", "192.0.2.1")
    .replace(/:\w+/gu, "1")}`;
  const identity = attachAccessAuthorization(
    { email: "person@example.invalid" },
    { identityKey: "person@example.invalid", role, source: "identity-role", bootstrapOpen: false },
  );
  const response = await routeApiV1Request(
    new Request(url, { method, headers: { "cf-access-jwt-assertion": "verified-by-test-double" } }),
    {
      accessEnvironment: {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
        // Present so that no handler gives up on configuration before it has checked the role.
        DB: {} as never,
        DEFAULT_TENANT_ID: "tenant-a",
      },
      accessVerification: { verifyToken: () => Promise.resolve(identity) },
      tenantId: "tenant-a",
      reports: {} as never,
    },
  );
  return response.status === 403;
}
