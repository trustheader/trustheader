import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/dependencies";
import type { DependencyStateStore } from "../../src/dns/dependencies";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("dependency state API module", () => {
  it("authenticates and scopes the domain read to the configured tenant", async () => {
    const list = vi.fn<DependencyStateStore["list"]>(() => Promise.resolve([]));
    const response = await handle(
      request("/api/v1/dependencies?policyDomain=EXAMPLE.INVALID"),
      dependencies({ list }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { policyDomain: "example.invalid", dependencies: [] },
    });
    expect(list).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("rejects missing authentication and malformed query input before reading state", async () => {
    const list = vi.fn<DependencyStateStore["list"]>(() => Promise.resolve([]));
    const missingAuth = await handle(
      new Request(
        "https://dashboard.example.invalid/api/v1/dependencies?policyDomain=example.invalid",
      ),
      dependencies({ list }),
    );
    expect(missingAuth?.status).toBe(401);

    for (const path of [
      "/api/v1/dependencies",
      "/api/v1/dependencies?policyDomain=example.invalid&policyDomain=other.invalid",
      "/api/v1/dependencies?policyDomain=example.invalid&unexpected=true",
      "/api/v1/dependencies?policyDomain=not_a_domain",
    ]) {
      expect((await handle(request(path), dependencies({ list })))?.status).toBe(400);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("returns standard method and configuration failures", async () => {
    const method = await handle(
      request("/api/v1/dependencies?policyDomain=example.invalid", "POST"),
      dependencies(),
    );
    const configuration = await handle(
      request("/api/v1/dependencies?policyDomain=example.invalid"),
      dependencies(),
    );

    expect(method?.status).toBe(405);
    expect(method?.headers.get("allow")).toBe("GET");
    expect(configuration?.status).toBe(500);
  });
});

function request(path: string, method = "GET") {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(overrides: Partial<DependencyStateStore> = {}): ApiHandlerDependencies {
  const dependencyStates =
    overrides.list === undefined
      ? undefined
      : {
          replace: async () => undefined,
          list: overrides.list,
          listTransitionFailures: async () => [],
        };
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    dependencyStates,
  } as ApiHandlerDependencies;
}
