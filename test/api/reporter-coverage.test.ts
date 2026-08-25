import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/reporter-coverage";
import { createApiReportRepository, type TenantReportStore } from "../../src/api/repository";
import type { ApiHandlerDependencies } from "../../src/api/routes";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function dependencies(overrides: Partial<ApiHandlerDependencies> = {}): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })) },
    tenantId: "tenant-a",
    reports: {
      listReports: vi.fn(() => Promise.resolve([])),
      findReport: vi.fn(() => Promise.resolve(null)),
      listReporterCoverage: vi.fn(() =>
        Promise.resolve([
          {
            reporterName: "Example receiver",
            reportType: "dmarc-aggregate" as const,
            firstReceivedAt: "2026-08-01T00:00:00.000Z",
            lastReceivedAt: "2026-08-20T00:00:00.000Z",
            receivedReportCount: 3,
            zeroVolumeReportCount: 1,
            cadenceHours: 24,
            timeSinceLastReceiptHours: 120,
            stoppedAfterHours: 72,
            status: "stopped-reporting" as const,
          },
        ]),
      ),
    },
    ...overrides,
  };
}

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

describe("reporter coverage API module", () => {
  it("keeps the reporter-coverage repository call behind the existing API tenant boundary", async () => {
    const listReporterCoverage = vi.fn(() => Promise.resolve([]));
    const store: TenantReportStore = {
      listReports: vi.fn(() => Promise.resolve([])),
      findReport: vi.fn(() => Promise.resolve(null)),
      listReporterCoverage,
    };
    const repository = createApiReportRepository(store);

    await expect(
      repository.listReporterCoverage?.(
        " tenant-a ",
        "example.invalid",
        new Date("2026-08-25T00:00:00.000Z"),
      ),
    ).resolves.toEqual([]);
    expect(listReporterCoverage).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      new Date("2026-08-25T00:00:00.000Z"),
    );
  });

  it("uses the authenticated tenant-scoped repository and returns an explicit never-reported boundary", async () => {
    const context = dependencies();
    const response = await handle(
      request("/api/v1/reporter-coverage?policyDomain=example.invalid"),
      context,
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        policyDomain: "example.invalid",
        receiptEvidence: "available",
        expectedReporterCoverage: { state: "not-configured" },
        reporters: [
          {
            reporterName: "Example receiver",
            status: "stopped-reporting",
            zeroVolumeReportCount: 1,
          },
        ],
      },
    });
    expect(context.reports.listReporterCoverage).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.any(Date),
    );
  });

  it("rejects a missing or ambiguous policy-domain query before reading coverage", async () => {
    const context = dependencies();
    const response = await handle(
      request("/api/v1/reporter-coverage?policyDomain=&extra=1"),
      context,
    );

    expect(response?.status).toBe(400);
    expect(context.reports.listReporterCoverage).not.toHaveBeenCalled();
  });

  it("does not handle another API path", async () => {
    await expect(
      handle(request("/api/v1/reporter-coverage-extra"), dependencies()),
    ).resolves.toBeNull();
  });
});
