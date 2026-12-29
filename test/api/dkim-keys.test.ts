import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/dkim-keys";
import type { DkimKeyObservationStore } from "../../src/storage/dkim-selectors";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("DKIM key API module", () => {
  it("authenticates and scopes the key history to the configured tenant", async () => {
    const list = vi.fn<DkimKeyObservationStore["list"]>(() => Promise.resolve([]));
    const response = await handle(
      request("/api/v1/dkim-keys?policyDomain=EXAMPLE.INVALID"),
      dependencies({ list }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { keys: [], monitoredSelectors: [] },
    });
    expect(list).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("rejects malformed or duplicate query values before reading observations", async () => {
    const list = vi.fn<DkimKeyObservationStore["list"]>(() => Promise.resolve([]));

    for (const path of [
      "/api/v1/dkim-keys",
      "/api/v1/dkim-keys?policyDomain=example.invalid&policyDomain=other.invalid",
      "/api/v1/dkim-keys?policyDomain=example.invalid&unexpected=true",
      "/api/v1/dkim-keys?policyDomain=not a domain",
    ]) {
      const response = await handle(request(path), dependencies({ list }));
      expect(response?.status).toBe(400);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("reports configuration and method errors in the standard envelope", async () => {
    const configuration = await handle(
      request("/api/v1/dkim-keys?policyDomain=example.invalid"),
      dependencies(),
    );
    const method = await handle(
      request("/api/v1/dkim-keys?policyDomain=example.invalid", "PATCH"),
      dependencies(),
    );

    expect(configuration?.status).toBe(500);
    expect(method?.status).toBe(405);
    expect(method?.headers.get("allow")).toBe("GET, POST, DELETE");
  });
});

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(
  overrides: Partial<{ readonly list: DkimKeyObservationStore["list"] }> = {},
): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })) },
    tenantId: "tenant-a",
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    dkimKeys: overrides.list === undefined ? undefined : { list: overrides.list },
  } as ApiHandlerDependencies;
}
