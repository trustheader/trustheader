import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/inbound-correspondents";
import type { ApiHandlerDependencies } from "../../src/api/routes";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound correspondents API module", () => {
  it("returns authenticated tenant-scoped collection and detail representations", async () => {
    const all = vi.fn(async () => rows());
    const context = dependencies({ sourceSurfaces: { all } as never });

    const collection = await handle(request("/api/v1/inbound/correspondents"), context);
    const detail = await handle(request("/api/v1/inbound/correspondents/SECOND.INVALID"), context);

    expect(collection?.status).toBe(200);
    await expect(collection?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        coverage: coverageDisclosure,
        correspondents: [
          { domain: "second.invalid", volume: 1, firstContact: true },
          { domain: "first.invalid", volume: 1, firstContact: true },
        ],
      },
    });
    expect(detail?.status).toBe(200);
    await expect(detail?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        coverage: coverageDisclosure,
        correspondent: { domain: "second.invalid", volume: 1 },
      },
    });
    expect(all).toHaveBeenCalledWith(expect.objectContaining({ params: ["tenant-a"] }));
  });

  it("rejects malformed request input before reading the source surfaces", async () => {
    const all = vi.fn(async () => rows());
    const context = dependencies({ sourceSurfaces: { all } as never });

    const malformed = await Promise.all(
      [
        "/api/v1/inbound/correspondents?unexpected=true",
        "/api/v1/inbound/correspondents/",
        "/api/v1/inbound/correspondents/not a domain",
      ].map((path) => handle(request(path), context)),
    );
    expect(malformed.map((response) => response?.status)).toEqual([400, 400, 400]);
    const method = await handle(
      request("/api/v1/inbound/correspondents", "POST", "unexpected body"),
      context,
    );
    expect(method?.status).toBe(405);
    expect(method?.headers.get("allow")).toBe("GET");
    expect(all).not.toHaveBeenCalled();
  });

  it("reports standard missing-source and missing-detail errors and ignores another path", async () => {
    const configuration = await handle(request("/api/v1/inbound/correspondents"), dependencies());
    const missing = await handle(
      request("/api/v1/inbound/correspondents/unknown.invalid"),
      dependencies({ sourceSurfaces: { all: async () => rows() } as never }),
    );

    expect(configuration?.status).toBe(500);
    expect(missing?.status).toBe(404);
    await expect(
      handle(request("/api/v1/inbound/correspondents-extra"), dependencies()),
    ).resolves.toBeNull();
  });
});

const coverageDisclosure = {
  scope: "observed-copies-only",
  completeness: "incomplete",
  bias: "policy-and-authentication-survival",
  rejectionBoundary: "before-worker",
  fullFlowDenominator: "unavailable",
  lossRate: "unavailable",
};

function request(path: string, method = "GET", body?: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    ...(body === undefined ? {} : { body }),
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(overrides: Partial<ApiHandlerDependencies> = {}): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-a",
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    ...overrides,
  } as ApiHandlerDependencies;
}

function rows() {
  return [
    row("first.invalid", "2026-08-26T10:00:00.000Z"),
    row("second.invalid", "2026-08-26T11:00:00.000Z"),
  ];
}

function row(senderDomain: string, receivedAt: string) {
  return {
    tenant_id: "tenant-a",
    sender_domain: senderDomain,
    first_seen_at: receivedAt,
    last_seen_at: receivedAt,
    evidence_id: `receipt-${senderDomain}`,
    received_at: receivedAt,
    dimensions_json: JSON.stringify({
      arcAuthenticationResults: [],
      arcSeals: [],
      listIdDomains: [],
    }),
    verdicts_json: JSON.stringify([{ result: "pass" }]),
  };
}
