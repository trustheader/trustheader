import { describe, expect, it, vi } from "vitest";

import {
  handleSourceDecisionRequest,
  type SourceDecisionDependencies,
} from "../../src/api/source-decisions";
import type { SourceDatabase, SourceQuery } from "../../src/features/sources/repository";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("source decision API", () => {
  it("authenticates before reading a source", async () => {
    const first = vi.fn();
    const response = await handleSourceDecisionRequest(
      new Request("https://dashboard.example.invalid/api/v1/sources/192.0.2.1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "authorized" }),
      }),
      dependencies(database({ first })),
    );

    expect(response.status).toBe(401);
    expect(first).not.toHaveBeenCalled();
  });

  it("stores a validated patch with the verified service-token identity", async () => {
    const batches: (readonly SourceQuery[])[] = [];
    const response = await handleSourceDecisionRequest(
      request("/api/v1/sources/192.0.2.1", "PATCH", {
        decision: "forwarder",
        tags: ["transactional"],
        mutedUntil: null,
      }),
      dependencies(
        database({
          batch: (queries) => {
            batches.push(queries);
            return Promise.resolve([{ changes: 1 }, { changes: 1 }]);
          },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.params).toEqual(expect.arrayContaining(["service-token:wave-8"]));
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        source: {
          decision: {
            sourceIp: "192.0.2.1",
            decision: "forwarder",
            tags: ["transactional"],
          },
        },
      },
    });
  });

  it.each([
    ["unreviewed", "uncategorized", "unreviewed"],
    ["approved", "authorized", "approved"],
    ["third-party", "forwarder", "third-party"],
    ["unauthorized", "unauthorized", "unauthorized"],
    ["uncategorized", "uncategorized", "unreviewed"],
    ["authorized", "authorized", "approved"],
    ["forwarder", "forwarder", "third-party"],
  ])("accepts %s, returns %s and stores %s", async (sent, returned, stored) => {
    const batches: (readonly SourceQuery[])[] = [];
    const response = await handleSourceDecisionRequest(
      request("/api/v1/sources/192.0.2.1", "PATCH", { decision: sent }),
      dependencies(
        database({
          batch: (queries) => {
            batches.push(queries);
            return Promise.resolve([{ changes: 1 }, { changes: 1 }]);
          },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(batches[0]?.[0]?.params).toContain(stored);
    await expect(response.json()).resolves.toMatchObject({
      data: { source: { decision: { decision: returned } } },
    });
  });

  it.each(["suspicious", "Authorized", "toString", "", null, 1])(
    "refuses %j as a decision on an address",
    async (decision) => {
      const batch = vi.fn();
      const response = await handleSourceDecisionRequest(
        request("/api/v1/sources/192.0.2.1", "PATCH", { decision }),
        dependencies(database({ batch })),
      );

      expect(response.status).toBe(400);
      expect(batch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ kind: "authorise", spfInclude: null }, "authorized", "approved"],
    [{ kind: "authorized", spfInclude: null }, "authorized", "approved"],
    [{ kind: "reject" }, "unauthorized", "unauthorized"],
    [{ kind: "mark-forwarder" }, "forwarder", "third-party"],
    [{ kind: "forwarder" }, "forwarder", "third-party"],
  ])("accepts the onboarding request %j and returns %s", async (body, returned, stored) => {
    const batches: (readonly SourceQuery[])[] = [];
    const response = await handleSourceDecisionRequest(
      request("/api/v1/sources/192.0.2.1/onboarding", "PATCH", body),
      dependencies(
        database({
          batch: (queries) => {
            batches.push(queries);
            return Promise.resolve([{ changes: 1 }, { changes: 1 }]);
          },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(batches[0]?.[0]?.params).toContain(stored);
    await expect(response.json()).resolves.toMatchObject({
      data: { source: { decision: { decision: returned } } },
    });
  });

  it("rejects the whole bulk request before writes when one address is invalid", async () => {
    const batch = vi.fn();
    const response = await handleSourceDecisionRequest(
      request("/api/v1/sources/decisions", "POST", {
        sourceIps: ["192.0.2.1", "not-an-address"],
        decision: "authorized",
      }),
      dependencies(database({ batch })),
    );

    expect(response.status).toBe(400);
    expect(batch).not.toHaveBeenCalled();
  });

  it("returns the durable onboarding queue for the authenticated tenant", async () => {
    const all = vi.fn(() => Promise.resolve([]));
    const response = await handleSourceDecisionRequest(
      getRequest("/api/v1/sources/onboarding"),
      dependencies(database({ all })),
    );

    expect(response.status).toBe(200);
    expect(all).toHaveBeenCalledOnce();
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { onboarding: [] },
    });
  });

  it("persists an onboarding rejection without inventing a malicious classification", async () => {
    const batches: (readonly SourceQuery[])[] = [];
    const response = await handleSourceDecisionRequest(
      request("/api/v1/sources/192.0.2.1/onboarding", "PATCH", {
        kind: "unauthorized",
      }),
      dependencies(
        database({
          batch: (queries) => {
            batches.push(queries);
            return Promise.resolve([{ changes: 1 }, { changes: 1 }]);
          },
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(batches[0]?.[0]?.params).toEqual(
      expect.arrayContaining(["unauthorized", JSON.stringify(["source-classification:unknown"])]),
    );
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        source: {
          decision: {
            sourceIp: "192.0.2.1",
            decision: "unauthorized",
            tags: ["source-classification:unknown"],
          },
        },
      },
    });
  });
});

function getRequest(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function request(path: string, method: string, body: object): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function dependencies(sourceSurfaces: SourceDatabase): SourceDecisionDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ common_name: "service-token:wave-8" })),
    },
    tenantId: "tenant-a",
    sourceSurfaces,
    now: () => new Date("2026-08-19T12:00:00.000Z"),
  };
}

function database(overrides: Partial<SourceDatabase> = {}): SourceDatabase {
  return {
    first<T>(query: SourceQuery): Promise<T | null> {
      if (query.sql.includes("FROM source WHERE")) {
        return Promise.resolve({ tenant_id: "tenant-a" } as T);
      }
      return Promise.resolve(null);
    },
    all: () => Promise.resolve([]),
    run: () => Promise.resolve(),
    batch: () => Promise.resolve([{ changes: 1 }, { changes: 1 }]),
    ...overrides,
  };
}
