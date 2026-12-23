import { describe, expect, it, vi } from "vitest";
import { routeApiV1Request } from "../../src/api/routes";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const path = "/api/v1/receipts/8/authenticity-refresh";
function fixture(role: "operator" | "viewer" = "operator") {
  const refresh = vi.fn(async () => ({
    status: "applied" as const,
    reportId: 12,
    verification: "verified-pass" as const,
    changed: true,
    replayReference: null,
  }));
  const append = vi.fn(async () => {});
  const dependencies: ApiHandlerDependencies = {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
      DEFAULT_TENANT_ID: "tenant-a",
      DB: {
        prepare: () => ({ bind: () => ({ first: async () => ({ role, assignment_count: 1 }) }) }),
      } as unknown as NonNullable<ApiHandlerDependencies["accessEnvironment"]["DB"]>,
    },
    accessVerification: {
      verifyToken: async () => ({ sub: "user-1", email: "operator@example.invalid" }),
    },
    tenantId: "tenant-a",
    reports: { listReports: async () => [], findReport: async () => null },
    audit: { append, list: async () => ({ events: [], nextCursor: null }) },
    receiptAuthenticityRefresh: refresh,
  };
  return { dependencies, refresh, append };
}
function request(suffix = "", body?: string) {
  return new Request(`https://dashboard.example.invalid${path}${suffix}`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "synthetic-token",
      ...(body === undefined
        ? {}
        : { "content-length": String(new TextEncoder().encode(body).byteLength) }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

describe("supported receipt authenticity refresh route", () => {
  it("uses the verified operator and fixed tenant, leaving successful atomic audit to the store", async () => {
    const f = fixture();
    const response = await routeApiV1Request(request(), f.dependencies);
    expect(response.status).toBe(200);
    expect(f.refresh).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptId: 8,
        tenantId: "tenant-a",
        actor: "operator@example.invalid",
      }),
    );
    expect(f.append).not.toHaveBeenCalled();
    expect(JSON.stringify(await response.json())).not.toContain("r2Key");
  });
  it("accepts a Workers bodyless POST with a non-null closed stream", async () => {
    const f = fixture();
    const incoming = request();
    Object.defineProperty(incoming, "body", {
      value: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    });
    expect((await routeApiV1Request(incoming, f.dependencies)).status).toBe(200);
    expect(f.refresh).toHaveBeenCalledOnce();
  });
  it("rejects query or body authority and records failed attempts", async () => {
    const f = fixture();
    expect((await routeApiV1Request(request("?tenantId=tenant-b"), f.dependencies)).status).toBe(
      400,
    );
    expect((await routeApiV1Request(request("", "{}"), f.dependencies)).status).toBe(400);
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.append).toHaveBeenCalledTimes(2);
  });
  it("denies a viewer before touching the archive or verdict", async () => {
    const f = fixture("viewer");
    expect((await routeApiV1Request(request(), f.dependencies)).status).toBe(403);
    expect(f.refresh).not.toHaveBeenCalled();
  });
});
