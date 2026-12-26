import { describe, expect, it, vi } from "vitest";

import {
  FAILURE_REPORTS_PATH,
  type FailureReportHandlerDependencies,
  handleFailureReportsRequest,
} from "../../src/api/failure-reports";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
  ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
  DB: roleDatabase("viewer"),
};

function request(path: string, method = "GET", authenticated = true): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: authenticated ? { "cf-access-jwt-assertion": "synthetic-access-token" } : {},
  });
}

function dependencies(): FailureReportHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
    },
    tenantId: "tenant-a",
    failureReports: {
      listFailureReports: vi.fn(() => Promise.resolve([])),
      countFailureReports: vi.fn(() => Promise.resolve(0)),
      findFailureReport: vi.fn((_tenantId, reportId) =>
        Promise.resolve(reportId === 7 ? ({ id: 7, title: "Synthetic source" } as never) : null),
      ),
    },
    purgeReport: vi.fn((_tenantId: string, reportId: number) =>
      Promise.resolve({ status: "purged" as const, reportId }),
    ),
    purgeDomain: vi.fn(() => Promise.resolve({ purgedReportIds: [7], hasMore: false })),
  };
}

describe("failure-report detail and manual purge API", () => {
  it("authenticates before reading or deleting", async () => {
    const deps = dependencies();
    const response = await handleFailureReportsRequest(
      request(`${FAILURE_REPORTS_PATH}/7`, "DELETE", false),
      deps,
    );

    expect(response.status).toBe(401);
    expect(deps.purgeReport).not.toHaveBeenCalled();
  });

  it("returns a tenant-scoped redacted detail", async () => {
    const deps = dependencies();
    const response = await handleFailureReportsRequest(request(`${FAILURE_REPORTS_PATH}/7`), deps);

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      data: { failureReport: { id: 7 } },
    });
  });

  it.each(["operator", "viewer"] as const)(
    "denies a %s before reading or deleting sensitive failure-report data",
    async (role) => {
      const deps: FailureReportHandlerDependencies = {
        ...dependencies(),
        accessEnvironment: {
          ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
          ACCESS_POLICY_AUD: "a".repeat(32),
          DB: roleDatabase(role),
        },
        accessVerification: {
          verifyToken: vi.fn(() => Promise.resolve({ email: `${role}@example.invalid` })),
        },
      };

      const detail = await handleFailureReportsRequest(request(`${FAILURE_REPORTS_PATH}/7`), deps);
      const purge = await handleFailureReportsRequest(
        request(`${FAILURE_REPORTS_PATH}/7`, "DELETE"),
        deps,
      );

      expect(detail.status).toBe(403);
      expect(purge.status).toBe(403);
      expect(deps.failureReports?.findFailureReport).not.toHaveBeenCalled();
      expect(deps.purgeReport).not.toHaveBeenCalled();
    },
  );

  it("fails closed when role resolution is not configured", async () => {
    const deps: FailureReportHandlerDependencies = {
      ...dependencies(),
      accessEnvironment: {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
      },
    };

    const response = await handleFailureReportsRequest(request(`${FAILURE_REPORTS_PATH}/7`), deps);

    expect(response.status).toBe(500);
    expect(deps.failureReports?.findFailureReport).not.toHaveBeenCalled();
  });

  it("purges one report or a bounded domain selection", async () => {
    const deps = dependencies();
    const report = await handleFailureReportsRequest(
      request(`${FAILURE_REPORTS_PATH}/7`, "DELETE"),
      deps,
    );
    const domain = await handleFailureReportsRequest(
      request(`${FAILURE_REPORTS_PATH}?policyDomain=example.invalid&limit=16`, "DELETE"),
      deps,
    );
    const defaultDomain = await handleFailureReportsRequest(
      request(`${FAILURE_REPORTS_PATH}?policyDomain=example.invalid`, "DELETE"),
      deps,
    );

    expect(report.status).toBe(200);
    expect(domain.status).toBe(200);
    expect(defaultDomain.status).toBe(200);
    expect(deps.purgeReport).toHaveBeenCalledWith("tenant-a", 7);
    expect(deps.purgeDomain).toHaveBeenCalledWith("tenant-a", "example.invalid", 16);
    expect(deps.purgeDomain).toHaveBeenLastCalledWith("tenant-a", "example.invalid", 16);
  });

  it("accepts bodyless DELETE requests presented as immediately closed streams", async () => {
    const deps = dependencies();
    const runtimeBodylessDelete = (path: string) =>
      new Request(`https://dashboard.example.invalid${path}`, {
        method: "DELETE",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        // @ts-expect-error undici requires duplex for a stream body
        duplex: "half",
      });

    const report = await handleFailureReportsRequest(
      runtimeBodylessDelete(`${FAILURE_REPORTS_PATH}/7`),
      deps,
    );
    const domain = await handleFailureReportsRequest(
      runtimeBodylessDelete(`${FAILURE_REPORTS_PATH}?policyDomain=example.invalid`),
      deps,
    );

    expect(report.status).toBe(200);
    expect(domain.status).toBe(200);
    expect(deps.purgeReport).toHaveBeenCalledWith("tenant-a", 7);
    expect(deps.purgeDomain).toHaveBeenCalledWith("tenant-a", "example.invalid", 16);
  });

  it.each([
    request(`${FAILURE_REPORTS_PATH}/0`, "DELETE"),
    request(`${FAILURE_REPORTS_PATH}/7?extra=true`, "DELETE"),
    request(`${FAILURE_REPORTS_PATH}?policyDomain=not_a_domain`, "DELETE"),
    request(`${FAILURE_REPORTS_PATH}?policyDomain=example.invalid&limit=1e2`, "DELETE"),
    request(`${FAILURE_REPORTS_PATH}?policyDomain=example.invalid&limit=17`, "DELETE"),
    request(FAILURE_REPORTS_PATH, "GET"),
  ])("rejects requests outside the frozen shape", async (input) => {
    expect((await handleFailureReportsRequest(input, dependencies())).status).toBe(
      input.method === "GET" ? 405 : 400,
    );
  });

  it("returns method-not-allowed before validating an unsupported method body", async () => {
    const response = await handleFailureReportsRequest(
      new Request(`https://dashboard.example.invalid${FAILURE_REPORTS_PATH}/7`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
        },
        body: "{}",
      }),
      dependencies(),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, DELETE");
  });
});

function roleDatabase(role: "admin" | "operator" | "viewer"): D1Database {
  return {
    prepare: vi.fn(() => ({
      bind: vi.fn(() => ({
        first: vi.fn(() => Promise.resolve({ role, assignment_count: 1 })),
      })),
    })),
  } as unknown as D1Database;
}
