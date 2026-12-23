import { describe, expect, it, vi } from "vitest";

import type { ApiHandlerDependencies } from "../../src/api/contract";
import type { ApiSuccess } from "../../src/api/http";
import { handle } from "../../src/api/modules/reporter-coverage";
import { createApiReportRepository, type TenantReportStore } from "../../src/api/repository";
import {
  createD1ReporterCoverageRepository,
  type ReporterCoverageRow,
} from "../../src/features/reporter-coverage/repository";
import { receiptFixture } from "../features/reporter-coverage/receipt-fixture";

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
  it("projects one mixed-origin reporter without letting backfill hide a live outage", async () => {
    const fixture = receiptFixture();
    try {
      const repository = createD1ReporterCoverageRepository(fixture.database);
      const context = dependencies();
      context.reports.listReporterCoverage = (tenant, domain) =>
        repository.listReporterCoverage(tenant, domain, new Date("2026-08-25T00:00:00.000Z"));
      const response = await handle(
        request("/api/v1/reporter-coverage?policyDomain=example.invalid"),
        context,
      );
      expect(response?.status).toBe(200);
      const body = (await response?.json<
        ApiSuccess<{
          policyDomain: string;
          reporters: readonly ReporterCoverageRow[];
          receiptEvidence: "no-receipts" | "available";
          expectedReporterCoverage: { state: "not-configured"; detail: string };
        }>
      >())!;
      expect(body.data.reporters).toHaveLength(3);
      const mixed = body.data.reporters.find(
        (row: { reporterName: string }) => row.reporterName === "Mixed receiver",
      );
      expect(mixed).toMatchObject({
        receivedReportCount: 3,
        cadenceHours: 24,
        status: "stopped-reporting",
        lastReceivedAt: "2026-08-25T00:00:00.000Z",
        lastLiveReceivedAt: "2026-08-02T00:00:00.000Z",
        timeSinceLastReceiptHours: 552,
        inclusionOrigins: { "authentically-included": 2, "operator-included": 1, unassessed: 0 },
        receiptOrigins: { smtp: 2, "http-tlsrpt": 0, "operator-upload": 1, unknown: 0 },
      });
      for (const name of ["Imported receiver", "Unknown receiver"]) {
        expect(
          body.data.reporters.find((row: { reporterName: string }) => row.reporterName === name),
        ).toMatchObject({
          cadenceHours: null,
          stoppedAfterHours: null,
          status: "cadence-unavailable",
          lastLiveReceivedAt: null,
        });
      }
    } finally {
      fixture.sqlite.close();
    }
  });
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
