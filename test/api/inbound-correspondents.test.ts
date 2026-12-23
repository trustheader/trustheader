import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/inbound-correspondents";
import { handle as handleSignals } from "../../src/api/modules/inbound-signals";
import type { InboundAssessabilityState } from "../../src/features/inbound/verdict-quality";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound correspondents API module", () => {
  it("keeps correspondent volume global while returning partial tenant score", async () => {
    const response = await handle(
      request("/api/v1/inbound/correspondents"),
      dependencies({
        sourceSurfaces: { all: async () => rows() } as never,
        inboundSignals: {
          loadQuality: async () => ({
            status: "partial",
            channels: [],
            eligiblePass: 1,
            eligibleFail: 1,
            excludedCount: 3,
            eligibleObservationRate: 0.5,
            tenantScore: null,
          }),
        },
      } as never),
    );
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        quality: { status: "partial", tenantScore: null, eligiblePass: 1, excludedCount: 3 },
        correspondents: [
          { domain: "second.invalid", volume: 1 },
          { domain: "first.invalid", volume: 1 },
        ],
      },
    });
  });
  it("discloses recorded extraction loss without inventing a rejection share", async () => {
    const response = await handle(
      request("/api/v1/inbound/correspondents"),
      dependencies({
        sourceSurfaces: { all: async () => rows() } as never,
        inboundExtractionLoss: {
          read: async () => ({
            window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
            observationState: "partial",
            recordedRejections: 3,
            byReason: [{ reason: "inbound-non-message-part-too-large", count: 3 }],
            rejectionShare: null,
          }),
        },
      } as never),
    );

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        extractionLoss: {
          observationState: "partial",
          recordedRejections: 3,
          rejectionShare: null,
        },
      },
    });
  });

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
        quality: unavailableQuality,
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
        quality: unavailableQuality,
        correspondent: { domain: "second.invalid", volume: 1 },
      },
    });
    expect(all).toHaveBeenCalledWith(expect.objectContaining({ params: ["tenant-a", 200, 2000] }));
  });

  it("returns an explicit unavailable quality state when no inbound assessment has been recorded", async () => {
    const response = await handle(
      request("/api/v1/inbound/correspondents"),
      dependencies({
        sourceSurfaces: { all: async () => rows() } as never,
        inboundSignals: {
          listSignals: async () => [],
          loadAssessability: async () => null,
        },
      }),
    );

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        quality: unavailableQuality,
      },
    });
  });

  it("retains correspondents when the independent quality read is unavailable", async () => {
    const response = await handle(
      request("/api/v1/inbound/correspondents"),
      dependencies({
        sourceSurfaces: { all: async () => rows() } as never,
        inboundSignals: {
          listSignals: async () => [],
          loadAssessability: async () => Promise.reject(new Error("quality store unavailable")),
        },
      }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        correspondents: [{ domain: "second.invalid" }, { domain: "first.invalid" }],
        quality: unavailableQuality,
      },
    });
  });

  it.each(["/api/v1/inbound/correspondents", "/api/v1/inbound/correspondents/second.invalid"])(
    "fails closed on singleton and quality read fallbacks for %s",
    async (path) => {
      const unavailable = async () => {
        throw new Error("quality store unavailable");
      };
      const repositories = [
        undefined,
        { loadAssessability: async () => assessableSingleton },
        { loadAssessability: async () => null },
        { loadAssessability: unavailable },
        { loadQuality: unavailable },
      ];
      for (const inboundSignals of repositories) {
        const response = await handle(
          request(path),
          dependencies({
            sourceSurfaces: { all: async () => rows() } as never,
            inboundSignals,
          } as never),
        );
        expect(response?.status).toBe(200);
        const body = (await response?.json()) as {
          data: { quality: unknown; correspondents?: unknown; correspondent?: unknown };
        };
        expect(body.data.quality).toEqual(unavailableQuality);
        expect(body.data.correspondents ?? body.data.correspondent).toBeDefined();
      }
    },
  );

  it("keeps signal delivery available when the shared legacy quality loader rejects", async () => {
    const response = await handleSignals(
      request("/api/v1/inbound/signals"),
      dependencies({
        inboundSignals: {
          listSignals: async () => [],
          loadAssessability: async () => Promise.reject(new Error("quality store unavailable")),
        },
      } as never),
    );
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { data: { quality: unknown; signals: unknown } };
    expect(body.data).toMatchObject({ signals: [] });
    expect(body.data.quality).toEqual(unavailableQuality);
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
  bias: "carried-sealed-chain-survival",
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
    inboundSignals: {
      listSignals: async () => [],
      loadAssessability: async () => assessability,
    },
    ...overrides,
  } as ApiHandlerDependencies;
}

const unavailableQuality = {
  status: "unavailable",
  channels: [],
  eligiblePass: 0,
  eligibleFail: 0,
  excludedCount: 0,
  eligibleObservationRate: null,
  tenantScore: null,
};

const assessableSingleton: InboundAssessabilityState = {
  tenantId: "tenant-a",
  status: "assessable",
  assessedAt: "2026-08-26T12:00:00.000Z",
  reason: null,
  remediation: "Legacy singleton is not channel-attributed.",
};

const assessability: InboundAssessabilityState = {
  tenantId: "tenant-a",
  status: "not-assessable",
  assessedAt: "2026-08-26T12:00:00.000Z",
  reason: "forwarded-re-evaluation",
  remediation: "Assess the original receiving hop separately.",
};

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
    verdicts_json: JSON.stringify([{ method: "dmarc", result: "pass" }]),
    first_contact: 1,
  };
}
