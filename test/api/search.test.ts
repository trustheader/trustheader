import { describe, expect, it, vi } from "vitest";

import { handle, routes } from "../../src/api/modules/search";
import { attachAccessAuthorization } from "../../src/security/roles";

const emptyResult = {
  query: "needle",
  groups: [],
  totalResults: 0,
  truncated: false,
};

describe("search API", () => {
  it("registers the authenticated GET route and preserves the tenant id", async () => {
    const search = { search: vi.fn(async () => emptyResult) };
    const response = await handle(request("/api/v1/search?q=%20needle%20"), dependencies(search));

    expect(routes).toEqual([
      { method: "GET", path: "/api/v1/search", access: "authenticated", handler: handle },
    ]);
    expect(response?.status).toBe(200);
    expect(search.search).toHaveBeenCalledWith("tenant-a", "needle");
  });

  it.each([
    "/api/v1/search",
    "/api/v1/search?q=one&q=two",
    "/api/v1/search?q=needle&extra=true",
    `/api/v1/search?q=${"x".repeat(129)}`,
  ])("rejects an invalid query: %s", async (path) => {
    const search = { search: vi.fn(async () => emptyResult) };
    const response = await handle(request(path), dependencies(search));
    expect(response?.status).toBe(400);
    expect(search.search).not.toHaveBeenCalled();
  });

  it("rejects bodies and non-GET methods and ignores other routes", async () => {
    const search = { search: vi.fn(async () => emptyResult) };
    expect(
      (await handle(request("/api/v1/search?q=needle", "POST"), dependencies(search)))?.status,
    ).toBe(405);
    await expect(
      handle(request("/api/v1/other?q=needle"), dependencies(search)),
    ).resolves.toBeNull();
  });

  it("returns a configuration error when no repository or D1 binding exists", async () => {
    const response = await handle(request("/api/v1/search?q=needle"), dependencies());
    expect(response?.status).toBe(500);
  });
});

function request(path: string, method = "GET", body?: string) {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
    ...(body === undefined ? {} : { body }),
  });
}

function dependencies(search?: { search(tenantId: string, query: string): Promise<unknown> }) {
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
    tenantId: "tenant-a",
    reports: {},
    search,
  } as never;
}
