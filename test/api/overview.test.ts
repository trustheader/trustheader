import { describe, expect, it, vi } from "vitest";

import { handleOverviewRequest, type OverviewHandlerDependencies } from "../../src/api/overview";
import type { OverviewRepository } from "../../src/features/overview";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("overview API", () => {
  it("authenticates inside the handler before loading tenant data", async () => {
    const load = vi.fn<OverviewRepository["load"]>();
    const response = await handleOverviewRequest(
      new Request("https://dashboard.example.invalid/api/v1/overview"),
      dependencies(load),
    );

    expect(response.status).toBe(401);
    expect(load).not.toHaveBeenCalled();
  });

  it("returns only the current caller identity and resolved role in a non-cacheable overview", async () => {
    const load = vi.fn<OverviewRepository["load"]>(async () => ({
      domains: [],
      rollups: [],
      alerts: [],
      assessments: [],
    }));
    const response = await handleOverviewRequest(
      authenticatedRequest("/api/v1/overview"),
      dependencies(load, true),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        overview: expect.any(Object),
        viewer: { identity: "reader@example.invalid", role: "operator" },
      },
    });
  });

  it("returns the projected stored overview without accepting query input", async () => {
    const load = vi.fn<OverviewRepository["load"]>(() =>
      Promise.resolve({
        domains: [],
        rollups: [],
        alerts: [],
        assessments: [],
      }),
    );
    const response = await handleOverviewRequest(
      authenticatedRequest("/api/v1/overview"),
      dependencies(load),
    );

    expect(response.status).toBe(200);
    expect(load).toHaveBeenCalledWith("tenant-a");
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        overview: {
          monitoredDomains: 0,
          messageVolume: 0,
          alignedPassRate: null,
          authenticityOrigins: {
            authenticallyIncluded: {
              messageVolume: 0,
              alignedPassRate: null,
              sendingSources: 0,
            },
            operatorIncluded: {
              messageVolume: 0,
              alignedPassRate: null,
              sendingSources: 0,
            },
            unassessed: {
              messageVolume: 0,
              alignedPassRate: null,
              sendingSources: 0,
            },
          },
          attention: [],
          recentActivity: [],
        },
      },
    });

    const rejected = await handleOverviewRequest(
      authenticatedRequest("/api/v1/overview?domain=example.invalid"),
      dependencies(load),
    );
    expect(rejected.status).toBe(400);
  });
});

function authenticatedRequest(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(
  load: OverviewRepository["load"],
  withRole = false,
): OverviewHandlerDependencies {
  return {
    accessEnvironment: withRole
      ? {
          ...accessEnvironment,
          ACCESS_ADMIN_IDENTITIES: "administrator@example.invalid",
          DEFAULT_TENANT_ID: "tenant-a",
          DB: {
            prepare: () => ({
              bind() {
                return this;
              },
              first: async () => ({ role: "operator", assignment_count: 1 }),
              all: async () => ({ results: [] }),
              run: async () => undefined,
            }),
          },
        }
      : accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve({ sub: "operator", email: "reader@example.invalid" }),
      ),
    },
    tenantId: "tenant-a",
    overview: { load },
  };
}
