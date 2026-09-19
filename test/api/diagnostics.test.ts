import { describe, expect, it, vi } from "vitest";

import {
  type DiagnosticsHandlerDependencies,
  handleDiagnosticsRequest,
} from "../../src/api/diagnostics";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
  DB: {
    prepare() {
      const statement = {
        bind() {
          return statement;
        },
        first() {
          return Promise.resolve({ role: null, assignment_count: 0 });
        },
      };
      return statement;
    },
  },
};

describe("diagnostics API", () => {
  it("authenticates before it loads tenant-scoped diagnostics", async () => {
    const load = vi.fn();

    const response = await handleDiagnosticsRequest(
      new Request("https://dashboard.example.invalid/api/v1/diagnostics"),
      dependencies(load),
    );

    expect(response.status).toBe(401);
    expect(load).not.toHaveBeenCalled();
  });

  it("returns measured diagnostics from the tenant-scoped repository instead of a literal", async () => {
    const load = vi.fn(() => Promise.resolve(measuredDiagnostics));
    const response = await handleDiagnosticsRequest(authenticatedRequest(), dependencies(load));

    expect(response.status).toBe(200);
    expect(load).toHaveBeenCalledWith("tenant-a", {
      from: "2026-07-21T00:00:00.000Z",
      to: "2026-08-20T00:00:00.000Z",
      previousFrom: "2026-06-21T00:00:00.000Z",
    });
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        diagnostics: { authorizationBootstrapOpen: true, ...measuredDiagnostics },
      },
    });
  });

  it("accepts a bodyless admin rebuild when the runtime presents an immediately closed stream", async () => {
    const load = vi.fn();
    const rebuild = vi.fn(() =>
      Promise.resolve({
        rowsWritten: 60,
        projected: counters(),
        authoritative: counters(),
        differences: counters(),
      }),
    );
    const request = new Request(
      "https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild",
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        // @ts-expect-error undici requires duplex for a stream body
        duplex: "half",
      },
    );
    expect(request.body).not.toBeNull();

    const response = await handleDiagnosticsRequest(request, {
      ...dependencies(load),
      accessVerification: {
        verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
      },
      diagnostics: { load, rebuild },
    } as never);

    expect(response.status).toBe(200);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(rebuild).toHaveBeenCalledWith("tenant-a", "2026-06-21", "2026-08-20");
    expect(load).not.toHaveBeenCalled();
  });

  it("accepts an explicitly zero-length framed admin rebuild", async () => {
    const load = vi.fn();
    const rebuild = vi.fn(() =>
      Promise.resolve({
        rowsWritten: 60,
        projected: counters(),
        authoritative: counters(),
        differences: counters(),
      }),
    );
    const response = await handleDiagnosticsRequest(
      new Request("https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-length": "0",
        },
        body: "",
      }),
      {
        ...dependencies(load),
        accessVerification: {
          verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
        },
        diagnostics: { load, rebuild },
      } as never,
    );

    expect(response.status).toBe(200);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects nonempty or chunked framing and query input before any rebuild", async () => {
    const load = vi.fn();
    const rebuild = vi.fn();
    const admin = {
      ...dependencies(load),
      accessVerification: {
        verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
      },
      diagnostics: { load, rebuild },
    } as never;
    const declaredNonempty = new Request(
      "https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild",
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-length": "1",
        },
        body: "x",
      },
    );
    const chunked = new Request(
      "https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild",
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "transfer-encoding": "chunked",
        },
        body: "x",
      },
    );
    const query = new Request(
      "https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild?unexpected=true",
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      },
    );

    const responses = await Promise.all([
      handleDiagnosticsRequest(declaredNonempty, admin),
      handleDiagnosticsRequest(chunked, admin),
      handleDiagnosticsRequest(query, admin),
    ]);

    expect(responses.map((response) => response.status)).toEqual([400, 400, 400]);
    expect(rebuild).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("denies operator and viewer rebuilds without touching the repository", async () => {
    for (const role of ["operator", "viewer"] as const) {
      const load = vi.fn();
      const rebuild = vi.fn();
      const response = await handleDiagnosticsRequest(
        new Request("https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild", {
          method: "POST",
          headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
        }),
        {
          ...dependencies(load),
          accessEnvironment: accessEnvironmentForRole(role),
          accessVerification: {
            verifyToken: vi.fn(() => Promise.resolve({ email: `${role}@example.invalid` })),
          },
          diagnostics: { load, rebuild },
        } as never,
      );

      expect(response.status).toBe(403);
      expect(rebuild).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    }
  });

  it("rebuilds only the authenticated tenant over both day windows without loading diagnostics", async () => {
    const load = vi.fn();
    const rebuild = vi.fn(() =>
      Promise.resolve({
        rowsWritten: 60,
        projected: counters(),
        authoritative: counters(),
        differences: counters(),
      }),
    );

    const response = await handleDiagnosticsRequest(
      new Request("https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ...dependencies(load),
        accessVerification: {
          verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
        },
        diagnostics: { load, rebuild },
      } as never,
    );

    expect(response.status).toBe(200);
    expect(rebuild).toHaveBeenCalledWith("tenant-a", "2026-06-21", "2026-08-20");
    expect(load).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: { diagnosticsCounters: { rowsWritten: 60, differences: counters() } },
    });
  });

  it("classifies a missing tenant as a configuration error before repository loading", async () => {
    const load = vi.fn();
    const response = await handleDiagnosticsRequest(authenticatedRequest(), {
      ...dependencies(load),
      tenantId: "   ",
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
    expect(load).not.toHaveBeenCalled();
  });
});

function authenticatedRequest(): Request {
  return new Request("https://dashboard.example.invalid/api/v1/diagnostics", {
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  });
}

function accessEnvironmentForRole(role: "operator" | "viewer") {
  return {
    ...accessEnvironment,
    DB: {
      prepare() {
        const statement = {
          bind() {
            return statement;
          },
          first() {
            return Promise.resolve({ role, assignment_count: 1 });
          },
        };
        return statement;
      },
    },
  };
}

function dependencies(load: ReturnType<typeof vi.fn>): DiagnosticsHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    now: () => new Date("2026-08-19T12:00:00.000Z"),
    tenantId: "tenant-a",
    diagnostics: { load },
  } as never;
}

function counters() {
  return {
    tenant_attributed_received_payloads: 0,
    payloads_with_accepted_report_children: 0,
    accepted_report_children: 0,
    resolved_classification_records: 0,
    active_unresolved: 0,
    deduplicated_payloads: 0,
    dead_lettered_payloads: 0,
    external_dependency_failure_payloads: 0,
  };
}

const measuredDiagnostics = {
  totals: {
    tenantAttributedReceivedPayloads: 12,
    payloadsWithAcceptedReportChildren: 10,
    payloadAcceptanceRate: 83.3,
    activeUnresolvedPayloads: { currentWindow: 1, previousWindow: 2 },
    acceptedReportChildren: 11,
    resolvedClassificationRecords: 2,
  },
  activeUnresolvedByProvenance: {
    "campaign-operator": 0,
    "structurally-invalid-non-report": 0,
    "standards-shaped-parser-routing-gap": 0,
    unavailable: 1,
  },
  lifecycleAnnotations: {
    deduplicatedPayloads: 1,
    deadLetteredPayloads: 0,
    externalDependencyFailurePayloads: 0,
  },
  retainedPayloadClasses: {
    standardsShapedNoStoredChild: 0,
    acceptedChildLifecycleHistory: 0,
    explicitHardeningRejections: 0,
    attachmentFreeOrNonReport: 0,
    opaqueRetryOrUnavailable: 0,
  },
  pipelineAlertHistory: [],
  throughput: {
    byReporter: [],
    byDomain: [],
  },
  unavailable: {},
};
