import { describe, expect, it, vi } from "vitest";

import {
  createD1InboundSignalsRepository,
  handle,
  type InboundSignalsRepository,
} from "../../src/api/modules/inbound-signals";
import type { InboundSignal } from "../../src/features/inbound/read-model";
import type { InboundAssessabilityState } from "../../src/features/inbound/verdict-quality";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

const signal: InboundSignal = {
  id: "receipt-1:self-spoof:tenant.invalid",
  kind: "self-spoof",
  subjectCorrespondentDomain: "tenant.invalid",
  evidence: { failingMethods: ["dmarc"], verdictProvenance: "unverified-channel" },
  observedAt: "2026-08-26T00:00:00.000Z",
};

const newlyRegisteredSignal: InboundSignal = {
  id: "receipt-2:newly-registered:sender.invalid",
  kind: "newly-registered",
  subjectCorrespondentDomain: "sender.invalid",
  evidence: {
    registrationDate: "2026-08-01T00:00:00.000Z",
    registrationAgeDays: 25,
    source: "rdap",
  },
  observedAt: "2026-08-26T00:00:00.000Z",
};

const assessability: InboundAssessabilityState = {
  tenantId: "tenant-a",
  status: "not-assessable",
  assessedAt: "2026-08-26T00:00:00.000Z",
  reason: "gateway-in-path",
  remediation: "Point the monitored domain's MX at the mailbox provider.",
};

describe("inbound signals API", () => {
  it("exposes frozen mixed-channel quality and event provenance without relabelling historical signals", async () => {
    const channelA = "a".repeat(32);
    const channelB = "b".repeat(32);
    const response = await handle(
      request("/api/v1/inbound/signals"),
      dependencies({
        listSignals: async () => [
          signal,
          { ...signal, id: "receipt-b", receivingChannelId: channelB, qualityState: "unavailable" },
        ],
        loadQuality: async () => ({
          status: "partial",
          channels: [
            {
              channelId: channelA,
              status: "assessable",
              assessedAt: signal.observedAt,
              reason: null,
              remediation: null,
              exclusion: { fromScores: false, fromRates: false, visible: true },
            },
            {
              channelId: channelB,
              status: "unavailable",
              assessedAt: null,
              reason: "receiving-route-unavailable",
              remediation: null,
              exclusion: { fromScores: true, fromRates: true, visible: true },
            },
          ],
          eligiblePass: 1,
          eligibleFail: 1,
          excludedCount: 3,
          eligibleObservationRate: 0.5,
          tenantScore: null,
        }),
      }),
    );
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { data: { quality: unknown; signals: unknown } };
    expect(body.data.quality).toMatchObject({
      status: "partial",
      eligiblePass: 1,
      eligibleFail: 1,
      excludedCount: 3,
      eligibleObservationRate: 0.5,
      tenantScore: null,
    });
    expect(body.data.signals).toMatchObject([
      { receivingChannelId: null, qualityState: "unavailable" },
      { receivingChannelId: channelB, qualityState: "unavailable" },
    ]);
  });
  it("fails closed with a complete quality shape when only singleton assessability is available", async () => {
    const repository: InboundSignalsRepository = {
      listSignals: vi.fn(() => Promise.resolve([signal])),
      loadAssessability: vi.fn(() =>
        Promise.resolve({ ...assessability, status: "assessable" as const }),
      ),
    };
    const response = await handle(request("/api/v1/inbound/signals"), dependencies(repository));
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { data: { quality: unknown; signals: unknown[] } };
    expect(body.data.quality).toEqual({
      status: "unavailable",
      channels: [],
      eligiblePass: 0,
      eligibleFail: 0,
      excludedCount: 0,
      eligibleObservationRate: null,
      tenantScore: null,
    });
    expect(body.data.signals).toMatchObject([
      { receivingChannelId: null, qualityState: "unavailable" },
    ]);
    expect(repository.loadAssessability).toHaveBeenCalledWith("tenant-a");
  });

  it("returns extraction loss beside verdict-derived signals", async () => {
    const response = await handle(request("/api/v1/inbound/signals"), {
      ...dependencies({
        listSignals: async () => [],
        loadAssessability: async () => null,
      }),
      inboundExtractionLoss: {
        read: async () => ({
          window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
          observationState: "partial",
          recordedRejections: 2,
          byReason: [{ reason: "inbound-header-bytes-exceeded", count: 2 }],
          rejectionShare: null,
        }),
      },
    } as never);

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        extractionLoss: {
          observationState: "partial",
          recordedRejections: 2,
          rejectionShare: null,
        },
      },
    });
  });

  it("always includes quality state and makes score/rate exclusion visible", async () => {
    const repository: InboundSignalsRepository = {
      listSignals: vi.fn(() => Promise.resolve([signal])),
      loadAssessability: vi.fn(() => Promise.resolve(assessability)),
    };
    const response = await handle(request("/api/v1/inbound/signals"), dependencies(repository));

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        coverage: coverageDisclosure,
        quality: {
          status: "unavailable",
          channels: [],
          eligiblePass: 0,
          eligibleFail: 0,
          excludedCount: 0,
          eligibleObservationRate: null,
          tenantScore: null,
        },
        signals: [{ kind: "self-spoof", subjectCorrespondentDomain: "tenant.invalid" }],
      },
    });
    expect(repository.listSignals).toHaveBeenCalledWith("tenant-a", 100);
  });

  it("uses an explicit unavailable quality state when no state has been recorded", async () => {
    const repository: InboundSignalsRepository = {
      list: vi.fn(() => Promise.resolve([])),
      getAssessability: vi.fn(() => Promise.resolve(null)),
    };
    const response = await handle(request("/api/v1/inbound/signals"), dependencies(repository));
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        coverage: coverageDisclosure,
        quality: {
          status: "unavailable",
          channels: [],
          eligiblePass: 0,
          eligibleFail: 0,
          excludedCount: 0,
          eligibleObservationRate: null,
          tenantScore: null,
        },
        signals: [],
      },
    });
  });

  it("returns a bounded newly-registered observation without treating it as a platform verdict", async () => {
    const repository: InboundSignalsRepository = {
      listSignals: vi.fn(() => Promise.resolve([newlyRegisteredSignal])),
      loadAssessability: vi.fn(() => Promise.resolve(assessability)),
    };
    const response = await handle(request("/api/v1/inbound/signals"), dependencies(repository));

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        signals: [
          {
            kind: "newly-registered",
            subjectCorrespondentDomain: "sender.invalid",
            evidence: {
              registrationDate: "2026-08-01T00:00:00.000Z",
              registrationAgeDays: 25,
              source: "rdap",
            },
          },
        ],
      },
    });
  });

  it("validates the read-only request before touching the repository", async () => {
    const repository: InboundSignalsRepository = {
      listSignals: vi.fn(() => Promise.resolve([])),
      loadAssessability: vi.fn(() => Promise.resolve(null)),
    };
    const context = dependencies(repository);
    await expect(
      handle(request("/api/v1/inbound/signals?extra=1"), context),
    ).resolves.toMatchObject({
      status: 400,
    });
    await expect(
      handle(request("/api/v1/inbound/signals", "POST"), context),
    ).resolves.toMatchObject({
      status: 405,
    });
    expect(repository.listSignals).not.toHaveBeenCalled();
  });

  it("fails closed when root has not wired the repository", async () => {
    await expect(handle(request("/api/v1/inbound/signals"), dependencies())).resolves.toMatchObject(
      {
        status: 500,
      },
    );
  });

  it("does not claim to handle another path", async () => {
    await expect(
      handle(request("/api/v1/inbound/signals/extra"), dependencies()),
    ).resolves.toBeNull();
  });

  it("keeps the D1 repository tenant-scoped and bounds persisted evidence", async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            statements.push({ sql, params });
            return {
              all: async () => ({
                results: [
                  {
                    tenant_id: "tenant-a",
                    signal_id: signal.id,
                    kind: signal.kind,
                    subject_correspondent_domain: signal.subjectCorrespondentDomain,
                    evidence_json: JSON.stringify(signal.evidence),
                    observed_at: signal.observedAt,
                  },
                ],
              }),
              first: async () => null,
              run: async () => ({}),
            };
          },
        };
      },
    };
    const repository = createD1InboundSignalsRepository(database as never);
    await expect(repository.listSignals?.("tenant-a", 100)).resolves.toEqual([
      { ...signal, receivingChannelId: null, qualityState: "unavailable" },
    ]);
    await repository.saveSignal?.("tenant-a", signal);
    expect(
      statements.every(({ sql }) => /tenant_id\s*=\s*\?/iu.test(sql) || /tenant_id/iu.test(sql)),
    ).toBe(true);
    expect(JSON.stringify(statements)).not.toContain("body");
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

function dependencies(
  inboundSignals?: InboundSignalsRepository,
): ApiHandlerDependencies & { readonly inboundSignals?: InboundSignalsRepository } {
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })) },
    tenantId: "tenant-a",
    reports: {} as ApiHandlerDependencies["reports"],
    ...(inboundSignals === undefined ? {} : { inboundSignals }),
  };
}

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}
