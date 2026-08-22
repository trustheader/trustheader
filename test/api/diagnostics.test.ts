import { describe, expect, it, vi } from "vitest";

import {
  type DiagnosticsHandlerDependencies,
  handleDiagnosticsRequest,
} from "../../src/api/diagnostics";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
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
      from: "2026-07-20T12:00:00.000Z",
      to: "2026-08-19T12:00:00.000Z",
      previousFrom: "2026-06-20T12:00:00.000Z",
    });
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: { diagnostics: measuredDiagnostics },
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

const measuredDiagnostics = {
  totals: {
    received: null,
    parsed: 10,
    parsedRate: 83.3,
    deduped: 1,
    failed: 1,
    previousFailed: 2,
    unknown: 0,
  },
  alerts: [],
  failureCategories: {
    malformed: 1,
    internal: 0,
    externalDependency: null,
  },
  throughput: {
    byReporter: [],
    byDomain: [],
  },
  unavailable: {
    received:
      "Receipt-boundary events are not retained; report and triage rows have different cardinalities.",
    parsedRate:
      "A parse rate needs receipt-boundary events, which are not retained in the applied schema.",
    externalDependency: "Stored triage outcomes do not classify dependency failures separately.",
  },
};
