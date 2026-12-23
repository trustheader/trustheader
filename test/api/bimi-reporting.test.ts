import { describe, expect, it, vi } from "vitest";

import {
  type BimiReportingApiDependencies,
  handle,
  routes,
} from "../../src/api/modules/bimi-reporting";
import type {
  BimiReportingEvidence,
  BimiReportingRepository,
} from "../../src/features/bimi-reporting";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

const projection = {
  status: "available" as const,
  draftVersion: "draft-adams-bimi-reporting-11" as const,
  namespace: "urn:example:bimi-reporting:draft-11",
  issues: [],
  domains: [],
};

describe("BIMI reporting API", () => {
  it("authenticates and returns the typed available projection without a posture claim", async () => {
    const load = vi.fn(() => Promise.resolve({ domainExists: true, evidence: evidence() }));
    const response = await handle(
      request("/api/v1/domains/Example.Invalid./bimi-reporting"),
      dependencies({ load }),
    );

    expect(routes).toEqual([
      {
        method: "GET",
        path: "/api/v1/domains/:domain/bimi-reporting",
        access: "authenticated",
        handler: handle,
      },
    ]);
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        policyDomain: "example.invalid",
        state: "available",
        namespace: projection.namespace,
        reportId: 42,
        observedAt: "2026-08-26T00:00:00.000Z",
        issues: [],
        projection,
      },
    });
    expect(load).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("keeps active-domain absence distinct from malformed stored evidence", async () => {
    const absent = await handle(
      request("/api/v1/domains/example.invalid/bimi-reporting"),
      dependencies({ load: vi.fn(() => Promise.resolve({ domainExists: true, evidence: null })) }),
    );
    const malformedEvidence: BimiReportingEvidence = {
      ...evidence(),
      status: "malformed",
      projection: {
        ...projection,
        status: "malformed",
        issues: ["The reporting projection is malformed."],
      },
    };
    const malformed = await handle(
      request("/api/v1/domains/example.invalid/bimi-reporting"),
      dependencies({
        load: vi.fn(() => Promise.resolve({ domainExists: true, evidence: malformedEvidence })),
      }),
    );

    await expect(absent?.json()).resolves.toMatchObject({
      data: {
        state: "absent",
        namespace: null,
        reportId: null,
        observedAt: null,
        issues: [],
        projection: null,
      },
    });
    await expect(malformed?.json()).resolves.toMatchObject({
      data: {
        state: "malformed",
        namespace: projection.namespace,
        issues: ["The reporting projection is malformed."],
        projection: { status: "malformed" },
      },
    });
  });

  it("returns not found for a foreign or inactive domain and does not disclose evidence", async () => {
    const load = vi.fn(() => Promise.resolve({ domainExists: false, evidence: null }));
    const response = await handle(
      request("/api/v1/domains/other.example.invalid/bimi-reporting"),
      dependencies({ load }),
    );

    expect(response?.status).toBe(404);
    await expect(response?.json()).resolves.toMatchObject({
      error: { code: "resource-not-found" },
    });
    expect(load).toHaveBeenCalledWith("tenant-a", "other.example.invalid");
  });

  it("authenticates before repository access and rejects invalid input", async () => {
    const load = vi.fn(() => Promise.resolve({ domainExists: true, evidence: null }));
    const context = dependencies({ load });
    const unauthenticated = await handle(
      new Request(
        "https://dashboard.example.invalid/api/v1/domains/example.invalid/bimi-reporting",
      ),
      context,
    );
    expect(unauthenticated?.status).toBe(401);
    expect(load).not.toHaveBeenCalled();

    for (const invalid of [
      "/api/v1/domains/not a domain/bimi-reporting",
      "/api/v1/domains/example.invalid/bimi-reporting?extra=true",
      "/api/v1/domains/example.invalid/bimi-reporting?x=1&x=2",
    ]) {
      expect((await handle(request(invalid), context))?.status, invalid).toBe(400);
    }
    expect(
      (await handle(request("/api/v1/domains/example.invalid/bimi-reporting", "POST"), context))
        ?.status,
    ).toBe(405);
    expect(load).not.toHaveBeenCalled();
  });

  it("fails closed when the repository is not wired and ignores other paths", async () => {
    const context = dependencies(undefined);
    expect(
      (await handle(request("/api/v1/domains/example.invalid/bimi-reporting"), context))?.status,
    ).toBe(500);
    await expect(
      handle(request("/api/v1/domains/example.invalid/bimi-reporting/extra"), context),
    ).resolves.toBeNull();
  });
});

function evidence(): BimiReportingEvidence {
  return {
    tenantId: "tenant-a",
    reportId: 42,
    policyDomain: "example.invalid",
    namespace: projection.namespace,
    status: projection.status,
    projection,
    observedAt: "2026-08-26T00:00:00.000Z",
  };
}

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function dependencies(
  bimiReporting: BimiReportingRepository | undefined,
): ApiHandlerDependencies & BimiReportingApiDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-a",
    reports: {
      listReports: vi.fn(() => Promise.resolve([])),
      findReport: vi.fn(() => Promise.resolve(null)),
    },
    bimiReporting,
  } as ApiHandlerDependencies & BimiReportingApiDependencies;
}
