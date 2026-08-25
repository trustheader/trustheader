import { describe, expect, it, vi } from "vitest";
import { handle, routes } from "../../src/api/modules/incidents";

describe("incident API", () => {
  it("authenticates list and renders review-only artifacts through injected capabilities", async () => {
    const repository = {
      list: vi.fn(async () => [summary()]),
      get: vi.fn(async () => incident()),
      update: vi.fn(),
    };
    const lookup = vi.fn(async () => ({
      email: "abuse@example.invalid",
      rdapUrl: "https://rdap.example.invalid/ip/192.0.2.10",
      role: "abuse" as const,
    }));
    expect(routes).toHaveLength(5);
    expect((await handle(request(), dependencies(repository, lookup)))?.status).toBe(200);
    const response = await handle(
      request("/incident-a/takedown"),
      dependencies(repository, lookup),
    );
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      data: { letter: { reviewOnly: true, sent: false, abuseContact: { role: "abuse" } } },
    });
    expect(lookup).toHaveBeenCalledWith("192.0.2.10");
  });

  it("fails mutation closed without an authenticated actor and never accepts one from input", async () => {
    const update = vi.fn();
    const response = await handle(
      request("/incident-a", "PATCH", { status: "resolved", actor: "forged" }),
      dependencies({ list: vi.fn(), get: vi.fn(), update }, undefined, { sub: "" }),
    );
    expect(response?.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
    const valid = await handle(
      request("/incident-a", "PATCH", { status: "resolved", note: "Reviewed." }),
      dependencies({ list: vi.fn(), get: vi.fn(), update: vi.fn(async () => incident()) }),
    );
    expect(valid?.status).toBe(200);
  });

  it("returns an explicit unavailable contact when RDAP enrichment fails", async () => {
    const response = await handle(
      request("/incident-a/takedown"),
      dependencies(
        { list: vi.fn(), get: vi.fn(async () => incident()), update: vi.fn() },
        vi.fn(async () => {
          throw new Error("RDAP unavailable");
        }),
      ),
    );
    await expect(response?.json()).resolves.toMatchObject({
      data: {
        letter: {
          abuseContact: null,
          body: expect.stringContaining("RDAP abuse contact unavailable"),
        },
      },
    });
  });
});

function request(path = "", method = "GET", body?: unknown) {
  return new Request(`https://dashboard.example.invalid/api/v1/incidents${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function dependencies(
  incidents: unknown,
  lookup?: unknown,
  identity: Record<string, unknown> = { email: "operator@example.invalid" },
) {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: { verifyToken: vi.fn(async () => identity) },
    tenantId: "tenant-a",
    incidents,
    incidentAbuseContacts: lookup === undefined ? undefined : { lookup },
    incidentClock: () => new Date("2026-08-24T04:00:00.000Z"),
  } as never;
}
function summary() {
  return {
    incidentId: "incident-a",
    sourceIp: "192.0.2.10",
    sourceNetwork: "192.0.2.0/24",
    status: "open",
    openedAt: "2026-08-24T00:00:00.000Z",
    lastObservedAt: "2026-08-24T00:00:00.000Z",
    resolution: null,
    totalVolume: 7,
    observationCount: 1,
  };
}
function incident() {
  return {
    ...summary(),
    evidence: [
      {
        observationKey: "observation-a",
        reportId: 1,
        sourceIp: "192.0.2.10",
        sourceNetwork: "192.0.2.0/24",
        observedAt: "2026-08-24T00:00:00.000Z",
        volume: 7,
        verdict: "dkim-fail-spf-fail",
        verdictQuality: "observed",
        policyDomain: "policy.example.invalid",
        recipientDomain: "recipient.example.invalid",
        reporterOrg: "Synthetic reporter",
        reportPeriodStart: "2026-08-23T00:00:00.000Z",
        reportPeriodEnd: "2026-08-24T00:00:00.000Z",
      },
    ],
    timeline: [],
  };
}
