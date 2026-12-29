import { describe, expect, it, vi } from "vitest";
import { OVERVIEW_PATH } from "../../src/api/overview";
import { ROLLOUT_PATH } from "../../src/api/rollout";
import type { ApiAssessmentRepository, ApiReportRepository } from "../../src/api/repository";
import {
  API_V1_ROUTES,
  handleAssessmentCollection,
  handleGetAssessment,
  handleGetReport,
  handleListReports,
  routeApiV1Request,
} from "../../src/api/routes";
import {
  type FailureRetentionDatabase,
  purgeFailureReport,
} from "../../src/storage/failure-retention";
import type { SqlCommand } from "../../src/storage/report-writer";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
  ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
  DB: {
    prepare() {
      throw new Error("Configured admin resolution must not query D1");
    },
  },
};

function authenticatedRequest(path: string, method = "GET", requestBody?: object): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(requestBody === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
  });
}

function repository() {
  const listReports = vi.fn<ApiReportRepository["listReports"]>(() => Promise.resolve([]));
  const findReport = vi.fn<ApiReportRepository["findReport"]>(() => Promise.resolve(null));
  return {
    reports: { listReports, findReport },
    listReports,
    findReport,
  };
}

function dependencies(reports: ApiReportRepository = repository().reports): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1", email: "user@example.invalid" })),
    },
    tenantId: "tenant-a",
    reports,
    audit: {
      append: vi.fn(() => Promise.resolve()),
      list: vi.fn(() => Promise.resolve({ events: [], nextCursor: null })),
    },
  };
}

async function body(response: Response): Promise<unknown> {
  return response.json();
}

describe("API v1 routing and authentication", () => {
  it("audits a successful failure purge only after raw deletion and receipt finalization", async () => {
    const auditAppend = vi.fn(() => Promise.resolve());
    const batches: (readonly SqlCommand[])[] = [];
    const events: string[] = [];
    const database: FailureRetentionDatabase = {
      first<T>() {
        return Promise.resolve({
          tenant_id: "tenant-a",
          report_id: 77,
          r2_key: "raw/dmarc-failure/2026-08-18/synthetic.eml",
        } as T);
      },
      all: () => Promise.resolve([]),
      batch(commands) {
        batches.push(commands);
        events.push(
          commands.some(({ sql }) => sql.includes("UPDATE ingest_receipt_event"))
            ? "finalization"
            : "tombstone",
        );
        return Promise.resolve();
      },
    };
    const purgeReport = (tenantId: string, reportId: number) =>
      purgeFailureReport({
        database,
        archive: {
          delete(key) {
            events.push(`raw:${key}`);
            return Promise.resolve();
          },
        },
        tenantId,
        reportId,
      });
    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/failure-reports/77", "DELETE"),
      {
        ...dependencies(),
        audit: {
          append: auditAppend,
          list: vi.fn(() => Promise.resolve({ events: [], nextCursor: null })),
        },
        purgeReport,
      },
    );

    expect(response.status).toBe(200);
    expect(events).toEqual([
      "tombstone",
      "raw:raw/dmarc-failure/2026-08-18/synthetic.eml",
      "finalization",
    ]);
    expect(batches[1]?.[0]?.sql).toContain("INSERT OR IGNORE INTO failure_report_purge_tombstone");
    expect(batches[1]?.[1]?.sql).toContain("UPDATE ingest_receipt_event");
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        method: "DELETE",
        routePath: "/api/v1/failure-reports/:reportId",
        pathParams: { reportId: "77" },
        outcome: 200,
      }),
    );
  });

  it("defines the frozen versioned routes", () => {
    const mounted = API_V1_ROUTES.map(({ method, path }) => ({ method, path }));
    expect(mounted).toContainEqual({ method: "GET", path: OVERVIEW_PATH });
    expect(mounted).toContainEqual({ method: "GET", path: ROLLOUT_PATH });
    expect(mounted).toEqual([
      { method: "GET", path: "/api/v1/inbound/capture-window" },
      { method: "POST", path: "/api/v1/inbound/capture-window" },
      { method: "GET", path: "/api/v1/inbound/capture-disposition" },
      { method: "POST", path: "/api/v1/inbound/capture-disposition" },
      { method: "GET", path: "/api/v1/inbound/correspondents" },
      { method: "GET", path: "/api/v1/inbound/correspondents/:domain" },
      { method: "GET", path: "/api/v1/inbound/signals" },
      { method: "GET", path: "/api/v1/inbound/posture" },
      { method: "GET", path: "/api/v1/inbound/setup" },
      { method: "POST", path: "/api/v1/inbound/setup" },
      { method: "PATCH", path: "/api/v1/inbound/setup" },
      { method: "GET", path: "/api/v1/domains/:domain/bimi-reporting" },
      { method: "GET", path: "/api/v1/domains/:domain/lookalikes" },
      { method: "POST", path: "/api/v1/domains/:domain/lookalikes/:id/dismiss" },
      { method: "GET", path: "/api/v1/domains/:domain/hosted-spf" },
      { method: "PUT", path: "/api/v1/domains/:domain/hosted-spf" },
      { method: "DELETE", path: "/api/v1/domains/:domain/hosted-spf" },
      { method: "GET", path: "/api/v1/domains/:domain/mta-sts" },
      { method: "PUT", path: "/api/v1/domains/:domain/mta-sts" },
      { method: "GET", path: "/api/v1/relay" },
      { method: "POST", path: "/api/v1/relay" },
      { method: "GET", path: "/api/v1/domains/:domain/probe" },
      { method: "POST", path: "/api/v1/domains/:domain/probe" },
      { method: "GET", path: "/api/v1/roles" },
      { method: "PUT", path: "/api/v1/roles/:identityKey" },
      { method: "DELETE", path: "/api/v1/roles/:identityKey" },
      { method: "GET", path: "/api/v1/audit" },
      { method: "GET", path: "/api/v1/source-entities" },
      { method: "PATCH", path: "/api/v1/source-entities/:entityKey" },
      { method: "POST", path: "/api/v1/source-entities/decisions" },
      { method: "GET", path: "/api/v1/usage" },
      { method: "GET", path: "/api/v1/retention" },
      { method: "GET", path: "/api/v1/registration" },
      { method: "GET", path: "/api/v1/dependencies" },
      { method: "GET", path: "/api/v1/dkim-keys" },
      { method: "POST", path: "/api/v1/dkim-keys" },
      { method: "DELETE", path: "/api/v1/dkim-keys" },
      { method: "GET", path: "/api/v1/reporter-coverage" },
      { method: "GET", path: "/api/v1/subdomains" },
      { method: "GET", path: "/api/v1/spf-activity" },
      { method: "GET", path: "/api/v1/setup-journey" },
      { method: "GET", path: "/api/v1/lockdown" },
      { method: "POST", path: "/api/v1/lockdown/verify" },
      { method: "GET", path: "/api/v1/tls-policy-effectiveness" },
      { method: "GET", path: "/api/v1/domains/:domain/hosted-bimi" },
      { method: "PUT", path: "/api/v1/domains/:domain/hosted-bimi/logo" },
      { method: "PUT", path: "/api/v1/domains/:domain/hosted-bimi/certificate" },
      { method: "GET", path: "/api/v1/managed-records" },
      { method: "POST", path: "/api/v1/managed-records/:recordKey/restore" },
      { method: "GET", path: "/api/v1/incidents" },
      { method: "GET", path: "/api/v1/incidents/:incidentId" },
      { method: "PATCH", path: "/api/v1/incidents/:incidentId" },
      { method: "POST", path: "/api/v1/incidents/:incidentId/acknowledge" },
      { method: "POST", path: "/api/v1/incidents/:incidentId/resolve" },
      { method: "GET", path: "/api/v1/incidents/:incidentId/evidence" },
      { method: "GET", path: "/api/v1/incidents/:incidentId/takedown" },
      { method: "GET", path: "/api/v1/compliance-evidence" },
      { method: "GET", path: "/api/v1/channel-deliveries" },
      { method: "PUT", path: "/api/v1/channel-deliveries/:channelId/headers" },
      { method: "GET", path: "/api/v1/search" },
      { method: "POST", path: "/api/v1/spam-check" },
      { method: "GET", path: "/api/v1/pending-changes" },
      { method: "POST", path: "/api/v1/pending-changes/detect" },
      { method: "POST", path: "/api/v1/pending-changes/:changeId/approve" },
      { method: "POST", path: "/api/v1/pending-changes/:changeId/decline" },
      { method: "POST", path: "/api/v1/proof-dns/scratch" },
      { method: "POST", path: "/api/v1/proof-dns/teardown" },
      { method: "POST", path: "/api/v1/proof-dns/hosted-spf-fixture-teardown" },
      { method: "GET", path: "/api/v1/instance" },
      { method: "GET", path: "/api/v1/viewer" },
      { method: "GET", path: "/api/v1/overview" },
      { method: "GET", path: "/api/v1/reports" },
      { method: "GET", path: "/api/v1/reports/import-status" },
      { method: "GET", path: "/api/v1/reports/:reportId" },
      { method: "GET", path: "/api/v1/reports/:reportId/records" },
      { method: "GET", path: "/api/v1/reports/:reportId/raw" },
      { method: "GET", path: "/api/v1/reports/:reportId/evidence" },
      {
        method: "PUT",
        path: "/api/v1/reports/:reportId/authenticity-override",
      },
      {
        method: "DELETE",
        path: "/api/v1/reports/:reportId/authenticity-override",
      },
      { method: "DELETE", path: "/api/v1/failure-reports" },
      { method: "GET", path: "/api/v1/failure-reports/:reportId" },
      { method: "DELETE", path: "/api/v1/failure-reports/:reportId" },
      { method: "POST", path: "/api/v1/reports/import" },
      { method: "POST", path: "/api/v1/reports/reprocess" },
      { method: "POST", path: "/api/v1/receipts/:receiptId/authenticity-refresh" },
      { method: "POST", path: "/api/v1/reports/synthetic-control/resolve" },
      { method: "POST", path: "/api/v1/assessments" },
      { method: "GET", path: "/api/v1/assessments" },
      { method: "GET", path: "/api/v1/assessments/:runId" },
      { method: "GET", path: "/api/v1/export" },
      { method: "GET", path: "/api/v1/scheduled-exports" },
      { method: "POST", path: "/api/v1/scheduled-exports" },
      { method: "GET", path: "/api/v1/scheduled-exports/:scheduleId" },
      { method: "PATCH", path: "/api/v1/scheduled-exports/:scheduleId" },
      { method: "DELETE", path: "/api/v1/scheduled-exports/:scheduleId" },
      {
        method: "GET",
        path: "/api/v1/scheduled-exports/:scheduleId/artifacts/:artifactId",
      },
      { method: "GET", path: "/api/v1/report-surface" },
      { method: "GET", path: "/api/v1/assessment-surface" },
      { method: "GET", path: "/api/v1/sources" },
      { method: "GET", path: "/api/v1/sources/onboarding" },
      { method: "PATCH", path: "/api/v1/sources/:sourceIp/onboarding" },
      { method: "GET", path: "/api/v1/sources/:sourceIp" },
      { method: "PATCH", path: "/api/v1/sources/:sourceIp" },
      { method: "POST", path: "/api/v1/sources/decisions" },
      { method: "GET", path: "/api/v1/sources/:sourceIp/history" },
      { method: "GET", path: "/api/v1/sources/:sourceIp/observations" },
      { method: "GET", path: "/api/v1/tls" },
      { method: "GET", path: "/api/v1/mta-sts/preview" },
      { method: "GET", path: "/api/v1/domains" },
      { method: "POST", path: "/api/v1/domains" },
      { method: "GET", path: "/api/v1/domains/:domain" },
      { method: "PATCH", path: "/api/v1/domains/:domain" },
      { method: "DELETE", path: "/api/v1/domains/:domain" },
      { method: "POST", path: "/api/v1/domains/:domain/verify" },
      { method: "POST", path: "/api/v1/domains/:domain/provider-dns" },
      { method: "POST", path: "/api/v1/domains/:domain/hosted-mta-sts" },
      { method: "GET", path: "/api/v1/domains/:domain/exit" },
      { method: "GET", path: "/api/v1/alerts/rules" },
      { method: "PATCH", path: "/api/v1/alerts/rules/:ruleId" },
      { method: "GET", path: "/api/v1/alerts/channels" },
      { method: "POST", path: "/api/v1/alerts/channels" },
      { method: "PATCH", path: "/api/v1/alerts/channels/:channelId" },
      { method: "DELETE", path: "/api/v1/alerts/channels/:channelId" },
      { method: "POST", path: "/api/v1/alerts/channels/:channelId/test" },
      { method: "GET", path: "/api/v1/alerts/history" },
      { method: "GET", path: "/api/v1/alerts/digests" },
      { method: "POST", path: "/api/v1/alerts/template-trigger" },
      { method: "GET", path: "/api/v1/rollout" },
      { method: "GET", path: "/api/v1/diagnostics" },
      { method: "GET", path: "/api/v1/diagnostics/dead-letters" },
      { method: "GET", path: "/api/v1/diagnostics/dead-letters/:id" },
      { method: "POST", path: "/api/v1/diagnostics/dead-letters/:id/replay" },
      { method: "POST", path: "/api/v1/diagnostics/counters/rebuild" },
    ]);
  });

  it("routes authenticity overrides through the authenticated tenant-scoped store", async () => {
    const apply = vi.fn(() =>
      Promise.resolve({ status: "applied" as const, replayReference: null }),
    );
    const findReportEvidence = vi.fn(() =>
      Promise.resolve({
        evidenceRecorded: false as const,
        reportId: 12,
        objectKey: "raw/dmarc-aggregate/2026-08-20/report.xml",
        receivedAt: "2026-08-20T00:00:00.000Z",
        detectedFormat: "dmarc-aggregate" as const,
        schemaGeneration: "rfc9990",
        reason: "predates-evidence-capture" as const,
        rawSize: null,
        sha256: null,
        warnings: null,
        authenticity: null,
      }),
    );
    const queue = { send: vi.fn(() => Promise.resolve()) };
    const deps = {
      ...dependencies(),
      reportSurfaces: { apply },
      reportEvidence: { findReportEvidence },
      archive: {
        put: vi.fn(() => Promise.resolve()),
        get: vi.fn(() => Promise.resolve(null)),
        delete: vi.fn(() => Promise.resolve()),
      },
      reportImport: {
        reportingDomain: "reports.example.invalid",
        domains: {} as never,
        archive: {} as never,
        queue,
        maxRawBytes: 1024,
      },
    } as unknown as ApiHandlerDependencies;

    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/reports/12/authenticity-override", "PUT", {
        decision: "exclude",
        reason: "Reviewed stored evidence.",
      }),
      deps,
    );

    expect(response.status).toBe(200);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        reportId: 12,
        actor: "user@example.invalid",
        decision: "exclude",
      }),
    );
    expect(findReportEvidence).toHaveBeenCalledWith("tenant-a", 12);
    expect(queue.send).not.toHaveBeenCalled();
  });

  it("routes the bounded synthetic triage control through the tenant-scoped store", async () => {
    const resolve = vi.fn(() =>
      Promise.resolve({
        status: "resolved" as const,
        reason: "deployed-browser-synthetic-control" as const,
        rows: [],
      }),
    );
    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/reports/synthetic-control/resolve", "POST", {
        objectKey: "raw/dmarc-aggregate/2026-08-29/01K3VTEST00000000000000000.xml",
      }),
      { ...dependencies(), syntheticTriageControls: { resolve } },
    );

    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        r2Key: "raw/dmarc-aggregate/2026-08-29/01K3VTEST00000000000000000.xml",
      }),
    );
  });

  it("routes a named template trigger without a recipient input", async () => {
    const dispatch = vi.fn(() => Promise.resolve());
    const resolveTrigger = vi.fn(() =>
      Promise.resolve({
        kind: "event" as const,
        event: {
          tenantId: "tenant-a",
          ruleId: 7,
          ruleType: "new-sender",
          eventKey: "persisted-event",
          policyDomain: "example.invalid",
          eventType: "new-sender",
          severity: "warn" as const,
          detail: null,
          delivery: "immediate" as const,
          channelIds: [],
          dedupeWindowSeconds: 0,
        },
      }),
    );
    const deps = {
      ...dependencies(),
      templateTrigger: {
        resolveTrigger,
        resolveVerifiedEmailDelivery: () =>
          Promise.resolve({ dispatch, deliverDigest: vi.fn(() => Promise.resolve()) }),
        log: vi.fn(),
      },
    } as unknown as ApiHandlerDependencies;

    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/alerts/template-trigger", "POST", {
        template: "new-sender",
      }),
      deps,
    );

    expect(response.status).toBe(200);
    expect(resolveTrigger).toHaveBeenCalledWith("new-sender");
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("fails closed when diagnostics storage is not configured", async () => {
    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/diagnostics"),
      dependencies(),
    );

    expect(response.status).toBe(500);
    await expect(body(response)).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });

  it("fails closed when rollout storage is not configured", async () => {
    const response = await routeApiV1Request(
      authenticatedRequest("/api/v1/rollout"),
      dependencies(),
    );

    expect(response.status).toBe(500);
    await expect(body(response)).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });

  it.each([
    ["assessment list", handleAssessmentCollection, "/api/v1/assessments", "GET"],
    ["assessment trigger", handleAssessmentCollection, "/api/v1/assessments", "POST"],
    ["assessment detail", handleGetAssessment, "/api/v1/assessments/41", "GET"],
  ] as const)("authenticates inside the %s handler", async (_, handler, path, method) => {
    const listAssessmentRuns = vi.fn(() => Promise.resolve([]));
    const findAssessmentRun = vi.fn(() => Promise.resolve(null));
    const assessments: ApiAssessmentRepository = {
      listAssessmentRuns,
      findAssessmentRun,
    };
    const enqueueSubject = vi.fn(() =>
      Promise.resolve({
        enqueued: true,
        state: "queued" as const,
        scheduledFor: Date.now(),
      }),
    );
    const response = await handler(
      new Request(`https://dashboard.example.invalid${path}`, {
        method,
        ...(method === "POST" ? { body: JSON.stringify({ policyDomain: "example.invalid" }) } : {}),
      }),
      {
        ...dependencies(),
        assessments,
        coordinator: { enqueueSubject },
      },
    );

    expect(response.status).toBe(401);
    expect(listAssessmentRuns).not.toHaveBeenCalled();
    expect(findAssessmentRun).not.toHaveBeenCalled();
    expect(enqueueSubject).not.toHaveBeenCalled();
  });

  it("accepts exactly the frozen assessment trigger body and returns 202", async () => {
    const enqueueSubject = vi.fn(() =>
      Promise.resolve({
        enqueued: true,
        state: "queued" as const,
        scheduledFor: Date.now(),
      }),
    );
    const deps = { ...dependencies(), coordinator: { enqueueSubject } };
    const accepted = await handleAssessmentCollection(
      authenticatedRequest("/api/v1/assessments", "POST", {
        policyDomain: "Example.Invalid",
      }),
      deps,
    );
    const rejected = await handleAssessmentCollection(
      authenticatedRequest("/api/v1/assessments", "POST", {
        policyDomain: "example.invalid",
        extra: true,
      }),
      deps,
    );

    expect(accepted.status).toBe(202);
    expect(await body(accepted)).toMatchObject({
      data: { policyDomain: "example.invalid", status: "queued" },
    });
    expect(rejected.status).toBe(400);
    expect(enqueueSubject).toHaveBeenCalledTimes(1);
  });

  it("rejects an assessment trigger without a JSON media type", async () => {
    const enqueueSubject = vi.fn(() =>
      Promise.resolve({
        enqueued: true,
        state: "queued" as const,
        scheduledFor: Date.now(),
      }),
    );
    const response = await handleAssessmentCollection(
      new Request("https://dashboard.example.invalid/api/v1/assessments", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "synthetic-access-token",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ policyDomain: "example.invalid" }),
      }),
      { ...dependencies(), coordinator: { enqueueSubject } },
    );

    expect(response.status).toBe(400);
    expect(enqueueSubject).not.toHaveBeenCalled();
  });

  it.each([
    ["list handler", handleListReports, "/api/v1/reports?policyDomain=example.invalid"],
    ["detail handler", handleGetReport, "/api/v1/reports/41"],
  ])("authenticates inside the %s before repository access", async (_, handler, path) => {
    const harness = repository();
    const response = await handler(
      new Request(`https://dashboard.example.invalid${path}`),
      dependencies(harness.reports),
    );

    expect(response.status).toBe(401);
    expect(await body(response)).toEqual({
      apiVersion: "v1",
      status: "error",
      error: { code: "authentication-required", message: "Access denied" },
    });
    expect(harness.listReports).not.toHaveBeenCalled();
    expect(harness.findReport).not.toHaveBeenCalled();
  });

  it("routes authenticated requests to the concrete handlers", async () => {
    const harness = repository();
    const deps = dependencies(harness.reports);

    const listResponse = await routeApiV1Request(
      authenticatedRequest("/api/v1/reports?policyDomain=example.invalid&limit=25"),
      deps,
    );
    const detailResponse = await routeApiV1Request(
      authenticatedRequest("/api/v1/reports/41"),
      deps,
    );

    expect(listResponse.status).toBe(200);
    expect(await body(listResponse)).toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { reports: [], nextCursor: null },
    });
    expect(harness.listReports).toHaveBeenCalledWith("tenant-a", {
      policyDomain: "example.invalid",
      limit: 26,
    });
    expect(detailResponse.status).toBe(404);
    expect(harness.findReport).toHaveBeenCalledWith("tenant-a", 41);
  });

  it("uses bound keyset cursors for report and assessment collection pages", async () => {
    const reports = [
      reportSummary(3, "2026-08-20T03:00:00.000Z"),
      reportSummary(2, "2026-08-20T02:00:00.000Z"),
      reportSummary(1, "2026-08-20T01:00:00.000Z"),
    ];
    const listReports = vi
      .fn<ApiReportRepository["listReports"]>()
      .mockResolvedValueOnce(reports)
      .mockResolvedValueOnce([]);
    const reportDeps = dependencies({
      listReports,
      findReport: vi.fn(() => Promise.resolve(null)),
    });
    const firstReports = await handleListReports(
      authenticatedRequest("/api/v1/reports?policyDomain=example.invalid&limit=2"),
      reportDeps,
    );
    const reportData: {
      data: { reports: unknown[]; nextCursor: string };
    } = await firstReports.json();
    expect(reportData.data.reports).toHaveLength(2);
    expect(reportData.data.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    await handleListReports(
      authenticatedRequest(
        `/api/v1/reports?policyDomain=example.invalid&limit=2&cursor=${reportData.data.nextCursor}`,
      ),
      reportDeps,
    );
    expect(listReports).toHaveBeenNthCalledWith(2, "tenant-a", {
      policyDomain: "example.invalid",
      limit: 3,
      cursor: { receivedAt: "2026-08-20T02:00:00.000Z", id: 2 },
    });
    const reboundReportCursor = await handleListReports(
      authenticatedRequest(
        `/api/v1/reports?policyDomain=other.invalid&limit=2&cursor=${reportData.data.nextCursor}`,
      ),
      reportDeps,
    );
    expect(reboundReportCursor.status).toBe(400);
    expect(listReports).toHaveBeenCalledTimes(2);

    const assessments = [
      assessmentSummary(3, "2026-08-20T03:00:00.000Z"),
      assessmentSummary(2, "2026-08-20T02:00:00.000Z"),
      assessmentSummary(1, "2026-08-20T01:00:00.000Z"),
    ];
    const listAssessmentRuns = vi
      .fn<ApiAssessmentRepository["listAssessmentRuns"]>()
      .mockResolvedValueOnce(assessments)
      .mockResolvedValueOnce([]);
    const assessmentDeps = {
      ...dependencies(),
      assessments: {
        listAssessmentRuns,
        findAssessmentRun: vi.fn(() => Promise.resolve(null)),
      },
    };
    const crossResourceCursor = await handleAssessmentCollection(
      authenticatedRequest(
        `/api/v1/assessments?policyDomain=example.invalid&cursor=${reportData.data.nextCursor}`,
      ),
      assessmentDeps,
    );
    expect(crossResourceCursor.status).toBe(400);
    expect(listAssessmentRuns).not.toHaveBeenCalled();
    const firstAssessments = await handleAssessmentCollection(
      authenticatedRequest("/api/v1/assessments?policyDomain=example.invalid&limit=2"),
      assessmentDeps,
    );
    const assessmentData: {
      data: { assessments: unknown[]; nextCursor: string };
    } = await firstAssessments.json();
    expect(assessmentData.data.assessments).toHaveLength(2);
    await handleAssessmentCollection(
      authenticatedRequest(
        `/api/v1/assessments?policyDomain=example.invalid&cursor=${assessmentData.data.nextCursor}`,
      ),
      assessmentDeps,
    );
    expect(listAssessmentRuns).toHaveBeenNthCalledWith(2, "tenant-a", {
      policyDomain: "example.invalid",
      limit: 3,
      cursor: { startedAt: "2026-08-20T02:00:00.000Z", id: 2 },
    });
  });
});

describe("API v1 validation and errors", () => {
  it.each([
    "/api/v1/reports",
    "/api/v1/reports?policyDomain=not%20a%20domain",
    "/api/v1/reports?policyDomain=example.invalid&limit=0",
    "/api/v1/reports?policyDomain=example.invalid&limit=2&limit=3",
    "/api/v1/reports?policyDomain=example.invalid&cursor=not-base64",
    "/api/v1/reports?policyDomain=example.invalid&unknown=value",
    "/api/v1/reports/not-a-number",
    "/api/v1/reports/1?unexpected=value",
  ])("rejects malformed path and query input: %s", async (path) => {
    const harness = repository();
    const response = await routeApiV1Request(
      authenticatedRequest(path),
      dependencies(harness.reports),
    );

    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({
      apiVersion: "v1",
      status: "error",
      error: { code: "invalid-request", message: "Request input is invalid" },
    });
    expect(harness.listReports).not.toHaveBeenCalled();
    expect(harness.findReport).not.toHaveBeenCalled();
  });

  it("rejects a body on the GET-only routes without consuming it", async () => {
    const harness = repository();
    const request = new Request(
      "https://dashboard.example.invalid/api/v1/reports?policyDomain=example.invalid",
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
        body: "{malformed-json",
      },
    );
    Object.defineProperty(request, "method", { value: "GET" });

    const response = await handleListReports(request, dependencies(harness.reports));

    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({
      apiVersion: "v1",
      status: "error",
      error: { code: "invalid-request", message: "Request input is invalid" },
    });
    expect(harness.listReports).not.toHaveBeenCalled();
  });

  it("returns the same JSON error envelope for method, route, and storage failures", async () => {
    const failingRepository: ApiReportRepository = {
      listReports: vi.fn(() => Promise.reject(new Error("database unavailable"))),
      findReport: vi.fn(() => Promise.resolve(null)),
    };
    const deps = dependencies(failingRepository);

    const responses = await Promise.all([
      routeApiV1Request(
        authenticatedRequest("/api/v1/reports?policyDomain=example.invalid", "POST"),
        deps,
      ),
      routeApiV1Request(authenticatedRequest("/api/v1/unknown"), deps),
      routeApiV1Request(authenticatedRequest("/api/v1/reports?policyDomain=example.invalid"), deps),
    ]);

    expect(responses.map((response) => response.status)).toEqual([405, 404, 500]);
    for (const response of responses) {
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const responseBody = await body(response);
      expect(responseBody).toMatchObject({
        apiVersion: "v1",
        status: "error",
      });
      if (!isRecord(responseBody) || !isRecord(responseBody.error)) {
        throw new Error("Expected the API error envelope");
      }
      expect(typeof responseBody.error.code).toBe("string");
      expect(typeof responseBody.error.message).toBe("string");
    }
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reportSummary(id: number, receivedAt: string) {
  return {
    id,
    reportType: "dmarc-aggregate" as const,
    policyDomain: "example.invalid",
    periodStart: 1,
    periodEnd: 2,
    receivedAt,
    recordCount: 1,
  };
}

function assessmentSummary(id: number, startedAt: string) {
  return {
    id,
    policyDomain: "example.invalid",
    startedAt,
    finishedAt: null,
    score: null,
    grade: null,
    outcome: "unknown" as const,
    errorCode: null,
  };
}
