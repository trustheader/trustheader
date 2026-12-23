import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/source-entities";
import type { SourceDatabase, SourceQuery } from "../../src/features/sources/repository";
import type { ApiHandlerDependencies } from "../../src/api/contract";

describe("source entities API", () => {
  it("returns tenant-scoped named sources and a per-entity blocker count", async () => {
    const queries: unknown[] = [];
    const all: SourceDatabase["all"] = async <T>(query: SourceQuery) => {
      queries.push(query);
      return [] as T[];
    };
    const response = await handle(request("/api/v1/source-entities"), dependencies({ all }));
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      data: { entities: [], blockerCountBySource: 0 },
    });
    expect(queries[0]).toMatchObject({ params: ["tenant-a"] });
  });

  it("stores an operator override against one encoded entity", async () => {
    const run = vi.fn<SourceDatabase["run"]>(() => Promise.resolve());
    const response = await handle(
      request("/api/v1/source-entities/domain%3Aexample.invalid", "PATCH", {
        decision: "forwarder",
      }),
      dependencies({
        first: async <T>() => ({ tenant_id: "tenant-a" }) as T,
        run,
      }),
    );
    expect(response?.status).toBe(200);
    expect(run.mock.calls[0]?.[0].params.slice(0, 3)).toEqual([
      "tenant-a",
      "domain:example.invalid",
      "forwarder",
    ]);
  });
});

function request(path: string, method = "GET", body?: object) {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function dependencies(overrides: Partial<SourceDatabase>): ApiHandlerDependencies {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: { verifyToken: () => Promise.resolve({ sub: "operator" }) },
    tenantId: "tenant-a",
    reports: { listReports: async () => [], findReport: async () => null },
    sourceSurfaces: {
      first: async () => null,
      all: async () => [],
      run: async () => undefined,
      ...overrides,
    },
  } as ApiHandlerDependencies;
}
