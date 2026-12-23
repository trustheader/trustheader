import { describe, expect, it } from "vitest";

import { authorize } from "../../src/api/authorization";
import { DIAGNOSTICS_COUNTER_REBUILD_PATH } from "../../src/api/diagnostics";
import { API_V1_ROUTES } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";

describe("API role authorization", () => {
  it("denies a viewer on every non-GET API route", async () => {
    const viewer = identity("viewer");
    const mutations = API_V1_ROUTES.filter(({ method }) => method !== "GET");
    expect(mutations.length).toBeGreaterThan(0);

    for (const route of mutations) {
      await expect(authorize(viewer, route, request(route))).resolves.toEqual({
        allowed: false,
        reason: "access-denied",
      });
    }
  });

  it("denies an operator on admin-only roles, relay, and proof DNS routes", async () => {
    const operator = identity("operator");
    const rolesRoutes = API_V1_ROUTES.filter(({ path }) => path.startsWith("/api/v1/roles"));
    expect(rolesRoutes.length).toBeGreaterThan(0);

    for (const route of rolesRoutes) {
      await expect(authorize(operator, route, request(route))).resolves.toMatchObject({
        allowed: false,
      });
    }
    await expect(
      authorize(
        operator,
        declared("POST", "/api/v1/relay"),
        new Request("https://dashboard.example.invalid/api/v1/relay", { method: "POST" }),
      ),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      authorize(
        operator,
        declared("POST", DIAGNOSTICS_COUNTER_REBUILD_PATH),
        new Request(`https://dashboard.example.invalid${DIAGNOSTICS_COUNTER_REBUILD_PATH}`, {
          method: "POST",
        }),
      ),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      authorize(
        identity("viewer"),
        declared("POST", DIAGNOSTICS_COUNTER_REBUILD_PATH),
        new Request(`https://dashboard.example.invalid${DIAGNOSTICS_COUNTER_REBUILD_PATH}`, {
          method: "POST",
        }),
      ),
    ).resolves.toMatchObject({ allowed: false });
    for (const path of ["/api/v1/proof-dns/scratch", "/api/v1/proof-dns/teardown"]) {
      await expect(
        authorize(
          operator,
          declared("POST", path),
          new Request(`https://dashboard.example.invalid${path}`, { method: "POST" }),
        ),
      ).resolves.toMatchObject({ allowed: false });
    }
    await expect(
      authorize(
        operator,
        declared("POST", "/api/v1/assessments"),
        new Request("https://dashboard.example.invalid/api/v1/assessments", { method: "POST" }),
      ),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("allows an admin and fails closed without a resolved role", async () => {
    const route = declared("DELETE", "/api/v1/domains/:domain");
    await expect(authorize(identity("admin"), route, request(route))).resolves.toMatchObject({
      allowed: true,
    });
    await expect(
      authorize({ email: "unresolved@example.invalid" }, route, request(route)),
    ).resolves.toMatchObject({
      allowed: false,
    });
  });
});

function declared(method: string, path: string) {
  const route = API_V1_ROUTES.find((entry) => entry.method === method && entry.path === path);
  if (!route) throw new Error(`Missing declaration: ${method} ${path}`);
  return route;
}

function identity(role: "admin" | "operator" | "viewer") {
  return attachAccessAuthorization(
    { email: `${role}@example.invalid` },
    {
      identityKey: `${role}@example.invalid`,
      role,
      source: "identity-role",
      bootstrapOpen: false,
    },
  );
}

function request(route: { method: string; path: string }): Request {
  return new Request(
    `https://dashboard.example.invalid${route.path.replaceAll(/:[^/]+/gu, "synthetic")}`,
    {
      method: route.method,
    },
  );
}
