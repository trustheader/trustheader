import { describe, expect, it, vi } from "vitest";

import {
  handleAssessmentSurface,
  handleReportSurface,
  handleSourceCollection,
  handleSourceDetail,
  handleSourceObservations,
  handleTlsSurface,
  type ProductSurfaceDependencies,
} from "../../src/api/product-surfaces";
import type { AssessmentFeatureRepository } from "../../src/features/assessments";
import type { ReportsFeatureRepository } from "../../src/features/reports";
import type { SourceDatabase, SourceQuery } from "../../src/features/sources/repository";
import type { TlsRptAnalyticsRepository } from "../../src/features/tls/analytics-model";
import { attachAccessAuthorization } from "../../src/security/roles";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function request(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function baseDependencies(): ProductSurfaceDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
  };
}

describe("authenticated product surface routes", () => {
  it("authenticates before touching a product repository", async () => {
    const getSourceVolume = vi.fn();
    const response = await handleReportSurface(
      new Request(
        "https://dashboard.example.invalid/api/v1/report-surface?policyDomain=example.invalid",
      ),
      {
        ...baseDependencies(),
        reportSurfaces: {
          getSourceVolume,
        } as unknown as ReportsFeatureRepository,
      },
    );

    expect(response.status).toBe(401);
    expect(getSourceVolume).not.toHaveBeenCalled();
  });

  it("returns one complete report view model and reachable source links", async () => {
    const events: string[] = [];
    const listTriageBrowserItems = vi.fn(
      (_tenantId: string, _policyDomain: string, _limit: number) =>
        Promise.resolve([
          {
            id: 1,
            objectKey: "raw/unknown/2026-08-21/foreign.eml",
            reportTypeHint: "unknown" as const,
            detectedReportType: null,
            kind: "unknown" as const,
            receivedAt: "2026-08-21T00:00:00.000Z",
            errorCode: "unknown-format",
            errorDetail: "Domain-scoped triage",
            reprocessStatus: "pending" as const,
          },
        ]),
    );
    const reportSurfaces: ReportsFeatureRepository = {
      getEvidenceAvailability() {
        events.push("evidence");
        return Promise.resolve("available");
      },
      getSourceVolume() {
        events.push("volume");
        return Promise.resolve({
          rows: [
            {
              sourceIp: "192.0.2.8",
              providerName: null,
              totalMessages: 4,
              passMessages: 3,
              failMessages: 1,
              unknownMessages: 0,
              alignedPassRate: 75,
              sourceHref: null,
            },
          ],
          longTail: null,
        });
      },
      listAlignmentObservations() {
        events.push("alignment");
        return Promise.resolve([]);
      },
      listReportBrowserItems(tenantId, query) {
        events.push("reports");
        expect(tenantId).toBe("tenant-a");
        expect(query).toEqual({
          policyDomain: "example.invalid",
          limit: 25,
          reporter: "Receiver",
          reportType: "tlsrpt",
          periodStart: 1_787_011_200,
          periodEnd: 1_787_097_600,
        });
        return Promise.resolve([]);
      },
      listTriageBrowserItems,
      findReportArchiveReference() {
        throw new Error("not used");
      },
    };
    const failureReports = {
      listFailureReports(tenantId: string, policyDomain: string, limit: number) {
        events.push("failure-reports");
        expect({ tenantId, policyDomain, limit }).toEqual({
          tenantId: "tenant-a",
          policyDomain: "example.invalid",
          limit: 25,
        });
        return Promise.resolve([]);
      },
      countFailureReports(tenantId: string, policyDomain: string) {
        expect({ tenantId, policyDomain }).toEqual({
          tenantId: "tenant-a",
          policyDomain: "example.invalid",
        });
        return Promise.resolve(0);
      },
      findFailureReport() {
        return Promise.resolve(null);
      },
    };
    const response = await handleReportSurface(
      request(
        "/api/v1/report-surface?policyDomain=example.invalid&limit=25&reporter=Receiver&reportType=tlsrpt&periodStart=1787011200&periodEnd=1787097600",
      ),
      {
        ...baseDependencies(),
        accessVerification: {
          verifyToken: vi.fn(() =>
            Promise.resolve(
              attachAccessAuthorization(
                { email: "admin@example.invalid" },
                {
                  identityKey: "admin@example.invalid",
                  role: "admin",
                  source: "identity-role",
                  bootstrapOpen: false,
                },
              ),
            ),
          ),
        },
        reportSurfaces,
        failureReports,
      },
    );

    expect(response.status).toBe(200);
    expect(events).toEqual(["evidence", "volume", "alignment", "reports", "failure-reports"]);
    expect(listTriageBrowserItems).toHaveBeenCalledWith("tenant-a", "example.invalid", 25);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      status: "ok",
      data: {
        sourceVolume: {
          evidenceAvailability: "available",
          rows: [
            {
              sourceIp: "192.0.2.8",
              sourceHref: "/sources/192.0.2.8",
            },
          ],
        },
        alignment: { evidenceAvailability: "available", totalMessages: 0 },
        triageItems: [{ id: 1, errorDetail: "Domain-scoped triage" }],
        triageCoverage: {
          complete: false,
          detail:
            "Rows received before domain-scoped triage recording are excluded; this is not total triage history.",
        },
        failureReports: [],
        failureReportsRestricted: false,
        failureReportCount: 0,
        failureReportPrivacy: {},
      },
    });
    expect(JSON.stringify(body)).toContain("local-part");
  });

  it("forwards reporter and period filters to alignment, volume, and evidence availability while keeping reportType list-only", async () => {
    const getEvidenceAvailability = vi.fn(() => Promise.resolve("available" as const));
    const getSourceVolume = vi.fn(() => Promise.resolve({ rows: [], longTail: null }));
    const listAlignmentObservations = vi.fn(() => Promise.resolve([]));
    const listReportBrowserItems = vi.fn(() => Promise.resolve([]));
    const reportSurfaces: ReportsFeatureRepository = {
      getEvidenceAvailability,
      getSourceVolume,
      listAlignmentObservations,
      listReportBrowserItems,
      listTriageBrowserItems: () => Promise.resolve([]),
      findReportArchiveReference: () => Promise.resolve(null),
    };
    const failureReports = {
      listFailureReports: () => Promise.resolve([]),
      countFailureReports: () => Promise.resolve(0),
      findFailureReport: () => Promise.resolve(null),
    };

    const response = await handleReportSurface(
      request(
        "/api/v1/report-surface?policyDomain=example.invalid&limit=25&reporter=Alpha&reportType=tlsrpt&periodStart=1787011200&periodEnd=1787097600",
      ),
      {
        ...baseDependencies(),
        reportSurfaces,
        failureReports,
      },
    );

    expect(response.status).toBe(200);
    const expectedEvidenceFilters = {
      reporter: "Alpha",
      periodStart: 1_787_011_200,
      periodEnd: 1_787_097_600,
    };
    expect(getEvidenceAvailability).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expectedEvidenceFilters,
    );
    expect(getSourceVolume).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      25,
      expectedEvidenceFilters,
    );
    expect(listAlignmentObservations).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      25,
      expectedEvidenceFilters,
    );
    expect(listReportBrowserItems).toHaveBeenCalledWith("tenant-a", {
      policyDomain: "example.invalid",
      limit: 25,
      reporter: "Alpha",
      reportType: "tlsrpt",
      periodStart: 1_787_011_200,
      periodEnd: 1_787_097_600,
    });
  });

  it("returns failure reports and unrestricted metadata for admin roles when reports exist", async () => {
    const adminFailureReport = { id: 42, title: "192.0.2.9", authFailure: ["dmarc"] } as never;
    const reportSurfaces: ReportsFeatureRepository = {
      getEvidenceAvailability: () => Promise.resolve("available"),
      getSourceVolume: () => Promise.resolve({ rows: [], longTail: null }),
      listAlignmentObservations: () => Promise.resolve([]),
      listReportBrowserItems: () => Promise.resolve([]),
      listTriageBrowserItems: () => Promise.resolve([]),
      findReportArchiveReference: () => Promise.resolve(null),
    };
    const failureReports = {
      listFailureReports: vi.fn(() => Promise.resolve([adminFailureReport])),
      countFailureReports: vi.fn(() => Promise.resolve(1)),
      findFailureReport: () => Promise.resolve(null),
    };
    const response = await handleReportSurface(
      request("/api/v1/report-surface?policyDomain=example.invalid"),
      {
        ...baseDependencies(),
        accessVerification: {
          verifyToken: vi.fn(() =>
            Promise.resolve(
              attachAccessAuthorization(
                { email: "admin@example.invalid" },
                {
                  identityKey: "admin@example.invalid",
                  role: "admin",
                  source: "identity-role",
                  bootstrapOpen: false,
                },
              ),
            ),
          ),
        },
        reportSurfaces,
        failureReports,
      },
    );

    expect(response.status).toBe(200);
    expect(failureReports.listFailureReports).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      100,
    );
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        failureReports: [{ id: 42, title: "192.0.2.9" }],
        failureReportsRestricted: false,
        failureReportCount: 1,
      },
    });
  });

  it("omits failure reports and signals restricted state with count for viewer and operator roles", async () => {
    for (const role of ["viewer", "operator"] as const) {
      const listFailureReports = vi.fn(() =>
        Promise.resolve([
          { id: 99, title: "192.0.2.99", originalMailFromDomain: "secret.invalid" } as never,
        ]),
      );
      const countFailureReports = vi.fn(() => Promise.resolve(2));
      const reportSurfaces: ReportsFeatureRepository = {
        getEvidenceAvailability: () => Promise.resolve("available"),
        getSourceVolume: () => Promise.resolve({ rows: [], longTail: null }),
        listAlignmentObservations: () => Promise.resolve([]),
        listReportBrowserItems: () => Promise.resolve([]),
        listTriageBrowserItems: () => Promise.resolve([]),
        findReportArchiveReference: () => Promise.resolve(null),
      };
      const failureReports = {
        listFailureReports,
        countFailureReports,
        findFailureReport: () => Promise.resolve(null),
      };
      const response = await handleReportSurface(
        request("/api/v1/report-surface?policyDomain=example.invalid"),
        {
          ...baseDependencies(),
          accessVerification: {
            verifyToken: vi.fn(() =>
              Promise.resolve(
                attachAccessAuthorization(
                  { email: `${role}@example.invalid` },
                  {
                    identityKey: `${role}@example.invalid`,
                    role,
                    source: "identity-role",
                    bootstrapOpen: false,
                  },
                ),
              ),
            ),
          },
          reportSurfaces,
          failureReports,
        },
      );

      expect(response.status).toBe(200);
      expect(listFailureReports).not.toHaveBeenCalled();
      expect(countFailureReports).toHaveBeenCalledWith("tenant-a", "example.invalid");
      const body: unknown = await response.json();
      expect(body).toMatchObject({
        status: "ok",
        data: {
          failureReports: [],
          failureReportsRestricted: true,
          failureReportCount: 2,
        },
      });
      expect(JSON.stringify(body)).not.toContain("secret.invalid");
    }
  });

  it("returns explicit empty selector coverage and compliance gaps", async () => {
    const assessmentSurfaces: AssessmentFeatureRepository = {
      listAssessmentRuns: () => Promise.resolve([]),
      findAssessmentRun: () => Promise.resolve(null),
      listSelectorPassRateBuckets: () => Promise.resolve([]),
      listComplianceTrendRows: () => Promise.resolve([]),
    };
    const response = await handleAssessmentSurface(
      request("/api/v1/assessment-surface?policyDomain=example.invalid&rangeDays=7"),
      {
        ...baseDependencies(),
        assessmentSurfaces,
        now: () => new Date("2026-08-18T12:00:00.000Z"),
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        history: [],
        detail: null,
        selectorHealth: {
          policyDomain: "example.invalid",
          catalogueCoverage: { bestEffort: true, complete: false },
          selectors: [],
        },
        complianceTrend: {
          policyDomain: "example.invalid",
          rangeDays: 7,
          endDate: "2026-08-18",
        },
      },
    });
  });

  it("does not mix a selected run from another policy domain into the surface", async () => {
    const assessmentSurfaces: AssessmentFeatureRepository = {
      listAssessmentRuns: () => Promise.resolve([]),
      findAssessmentRun: () =>
        Promise.resolve({
          id: 41,
          policyDomain: "other.example.invalid",
          startedAt: "2026-08-18T00:00:00.000Z",
          finishedAt: "2026-08-18T00:00:01.000Z",
          score: 100,
          grade: "A",
          outcome: "complete",
          errorCode: null,
          findings: [],
        }),
      listSelectorPassRateBuckets: () => Promise.resolve([]),
      listComplianceTrendRows: () => Promise.resolve([]),
    };
    const response = await handleAssessmentSurface(
      request("/api/v1/assessment-surface?policyDomain=example.invalid&runId=41"),
      { ...baseDependencies(), assessmentSurfaces },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { detail: null },
    });
  });

  it("decodes a source address only after authentication and scopes the lookup", async () => {
    const queries: unknown[] = [];
    const sourceSurfaces: SourceDatabase = {
      first<T>(query: SourceQuery): Promise<T | null> {
        queries.push(query);
        return Promise.resolve(null);
      },
      all<T>(): Promise<readonly T[]> {
        return Promise.resolve([]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };
    const response = await handleSourceDetail(request("/api/v1/sources/2001%3Adb8%3A%3A1"), {
      ...baseDependencies(),
      sourceSurfaces,
    });

    expect(response.status).toBe(404);
    expect(queries).toEqual([expect.objectContaining({ params: ["tenant-a", "2001:db8::1"] })]);
  });

  it("returns the bounded source inventory and its truncation state", async () => {
    const sourceSurfaces: SourceDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve(null);
      },
      all<T>(): Promise<readonly T[]> {
        return Promise.resolve([
          {
            tenant_id: "tenant-a",
            ip: "192.0.2.8",
            ptr: null,
            fcrdns_ok: null,
            asn: null,
            as_org: null,
            provider_key: null,
            classification: null,
            first_seen: "2026-08-18T00:00:00.000Z",
            last_seen: "2026-08-18T01:00:00.000Z",
            message_count: 4,
          },
        ] as T[]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };

    const response = await handleSourceCollection(request("/api/v1/sources"), {
      ...baseDependencies(),
      sourceSurfaces,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        truncated: false,
        sources: [{ ip: "192.0.2.8", messageCount: 4 }],
      },
    });
  });

  it("returns opaque source-observation cursors and rejects a changed page limit", async () => {
    const sourceSurfaces: SourceDatabase = {
      first<T>(): Promise<T | null> {
        return Promise.resolve({ tenant_id: "tenant-a" } as T);
      },
      all<T>(query: SourceQuery): Promise<readonly T[]> {
        if (query.sql.includes("AS message_count, row.disposition")) {
          return Promise.resolve([
            observationRow(12, 1_787_097_600),
            observationRow(11, 1_787_011_200),
          ] as T[]);
        }
        return Promise.resolve([]);
      },
      run(): Promise<void> {
        return Promise.resolve();
      },
    };
    const first = await handleSourceObservations(
      request("/api/v1/sources/192.0.2.8/observations?limit=1"),
      { ...baseDependencies(), sourceSurfaces },
    );
    const firstBody: {
      data: { observations: unknown[]; nextCursor: string };
    } = await first.json();

    expect(first.status).toBe(200);
    expect(firstBody.data.observations).toHaveLength(1);
    expect(firstBody.data.nextCursor).toEqual(expect.any(String));

    const changedLimit = await handleSourceObservations(
      request(
        `/api/v1/sources/192.0.2.8/observations?limit=2&cursor=${encodeURIComponent(firstBody.data.nextCursor)}`,
      ),
      { ...baseDependencies(), sourceSurfaces },
    );
    expect(changedLimit.status).toBe(400);
  });

  it("bounds TLS analytics by a validated range and tenant", async () => {
    const getDomainAnalytics = vi.fn<TlsRptAnalyticsRepository["getDomainAnalytics"]>(
      (_tenantId, query) =>
        Promise.resolve({
          policyDomain: query.policyDomain,
          receivedSince: query.receivedSince,
          totals: { successfulSessions: 0, failedSessions: 0 },
          timeSeries: [],
          failureTypes: [],
          failingMxHosts: [],
          reporters: [],
        }),
    );
    const response = await handleTlsSurface(
      request("/api/v1/tls?policyDomain=example.invalid&rangeDays=7"),
      {
        ...baseDependencies(),
        tlsSurfaces: { getDomainAnalytics },
        now: () => new Date("2026-08-18T12:00:00.000Z"),
      },
    );

    expect(response.status).toBe(200);
    expect(getDomainAnalytics).toHaveBeenCalledWith("tenant-a", {
      policyDomain: "example.invalid",
      receivedSince: "2026-08-11T12:00:00.000Z",
    });
  });

  it("includes optional _smtp._tls DNS status and expected destinations on TLS surface reads", async () => {
    const getDomainAnalytics = vi.fn<TlsRptAnalyticsRepository["getDomainAnalytics"]>(
      (_tenantId, query) =>
        Promise.resolve({
          policyDomain: query.policyDomain,
          receivedSince: query.receivedSince,
          totals: { successfulSessions: 0, failedSessions: 0 },
          timeSeries: [],
          failureTypes: [],
          failingMxHosts: [],
          reporters: [],
        }),
    );
    const token = "a".repeat(48);
    const response = await handleTlsSurface(
      request("/api/v1/tls?policyDomain=example.invalid&rangeDays=30"),
      {
        ...baseDependencies(),
        tlsSurfaces: { getDomainAnalytics },
        domains: {
          find: vi.fn(() =>
            Promise.resolve({
              tenant_id: "tenant-a",
              domain: "example.invalid",
              added_at: "2026-08-01T00:00:00.000Z",
              report_expectation_started_at: "2026-08-01T00:00:00.000Z",
              ingest_mode: "central",
              report_token: token,
              is_active: 1,
              intentionally_non_sending: null,
            }),
          ),
        } as unknown as NonNullable<ProductSurfaceDependencies["domains"]>,
        snapshots: {
          latest: vi.fn(() =>
            Promise.resolve({
              id: "snap-1",
              tenantId: "tenant-a",
              domain: "example.invalid",
              observedAt: "2026-08-18T11:00:00.000Z",
              trigger: "on-demand" as const,
              records: [
                {
                  recordKind: "tls-rpt" as const,
                  lookupName: "_smtp._tls.example.invalid",
                  recordType: "TXT" as const,
                  selectorKey: "",
                  answerIndex: 0,
                  state: "absent" as const,
                  value: null,
                  preference: null,
                  errorCode: null,
                },
              ],
            }),
          ),
        } as unknown as NonNullable<ProductSurfaceDependencies["snapshots"]>,
        reportingDomain: "reports.example.invalid",
        hostedBimiPublicBaseUrl: "https://mta-sts.example.invalid",
      } as ProductSurfaceDependencies,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { tlsReporting?: Record<string, unknown> } };
    expect(body.data.tlsReporting).toMatchObject({
      kind: "tls-reporting",
      required: false,
      name: "_smtp._tls.example.invalid",
      status: "missing",
      checkedAt: "2026-08-18T11:00:00.000Z",
      expected: `v=TLSRPTv1; rua=mailto:${token}@reports.example.invalid`,
      expectedDestinations: [
        `mailto:${token}@reports.example.invalid`,
        "https://mta-sts.example.invalid/v1/tls",
      ],
    });
  });
});

function observationRow(rowId: number, periodEnd: number) {
  return {
    tenant_id: "tenant-a",
    row_id: rowId,
    report_id: rowId,
    policy_domain: "example.invalid",
    period_start: periodEnd - 86_400,
    period_end: periodEnd,
    message_count: 1,
    disposition: "none",
    dkim_evaluated: "pass",
    spf_evaluated: "pass",
  };
}
