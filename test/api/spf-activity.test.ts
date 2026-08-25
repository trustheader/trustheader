import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/spf-activity";
import type { ApiHandlerDependencies } from "../../src/api/routes";
import type { SourceDatabase, SourceQuery } from "../../src/features/sources/repository";
import type { DnsResponse, RecordType, Resolver } from "../../src/shared/resolver";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("SPF activity API module", () => {
  it("authenticates, validates the selectable window, and scopes observed rows to the tenant", async () => {
    const queries: SourceQuery[] = [];
    const all: SourceDatabase["all"] = <T>(query: SourceQuery): Promise<readonly T[]> => {
      queries.push(query);
      return Promise.resolve([]);
    };
    const response = await handle(
      request("/api/v1/spf-activity?policyDomain=EXAMPLE.INVALID&rangeDays=30"),
      dependencies(all),
    );

    expect(response?.status).toBe(200);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.params.slice(0, 2)).toEqual(["tenant-a", "example.invalid"]);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        policyDomain: "example.invalid",
        rangeDays: 30,
        prunePreview: { publishes: false },
      },
    });
  });

  it("rejects invalid input before database or DNS work", async () => {
    const queries: SourceQuery[] = [];
    const all: SourceDatabase["all"] = <T>(query: SourceQuery): Promise<readonly T[]> => {
      queries.push(query);
      return Promise.resolve([]);
    };
    const deps = dependencies(all);

    for (const path of [
      "/api/v1/spf-activity",
      "/api/v1/spf-activity?policyDomain=example.invalid&rangeDays=14",
      "/api/v1/spf-activity?policyDomain=example.invalid&unexpected=true",
    ]) {
      expect((await handle(request(path), deps))?.status).toBe(400);
    }
    expect(queries).toEqual([]);
  });
});

function request(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(all: SourceDatabase["all"]): ApiHandlerDependencies {
  const resolver: Resolver = {
    query(name: string, type: RecordType): Promise<DnsResponse> {
      return Promise.resolve({
        transport: "json",
        resolver: "primary",
        message: {
          Status: 0,
          Answer:
            name === "example.invalid" && type === "TXT"
              ? [{ name, type: 16, TTL: 300, data: '"v=spf1 -all"' }]
              : [],
        },
      });
    },
  };
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })) },
    tenantId: "tenant-a",
    reports: { listReports: () => Promise.resolve([]), findReport: () => Promise.resolve(null) },
    sourceSurfaces: {
      first: () => Promise.resolve(null),
      all,
      run: () => Promise.resolve(),
    },
    subdomainResolver: resolver,
  } as ApiHandlerDependencies;
}
