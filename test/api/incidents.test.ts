import { describe, expect, it, vi } from "vitest";
import { handle, routes } from "../../src/api/modules/incidents";
import { type AccessRole, attachAccessAuthorization } from "../../src/security/roles";

describe("incident API", () => {
  it.each(["acknowledge", "resolve"])("mounts the tenant-scoped %s action", async (action) => {
    const update = vi.fn(async () => incident());
    const response = await handle(
      request(`/incident-a/${action}`, "POST", {}),
      dependencies({ list: vi.fn(), get: vi.fn(async () => incident()), update }),
    );
    expect(response?.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      "tenant-a",
      "incident-a",
      { status: action === "acknowledge" ? "investigating" : "resolved" },
      "operator@example.invalid",
      "2026-08-24T04:00:00.000Z",
    );
  });
  it("makes acknowledge on resolved a no-op without restricting generic PATCH", async () => {
    const resolved = { ...incident(), status: "resolved" };
    const repository = {
      list: vi.fn(),
      get: vi.fn(async () => resolved),
      update: vi.fn(async () => ({ ...resolved, status: "investigating" })),
    };
    const response = await handle(
      request("/incident-a/acknowledge", "POST", { note: "Must not reopen." }),
      dependencies(repository),
    );
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({ data: { incident: resolved } });
    expect(repository.get).toHaveBeenCalledWith("tenant-a", "incident-a");
    expect(repository.update).not.toHaveBeenCalled();
    const patch = await handle(
      request("/incident-a", "PATCH", { status: "investigating" }),
      dependencies(repository),
    );
    expect(patch?.status).toBe(200);
    expect(repository.update).toHaveBeenCalledWith(
      "tenant-a",
      "incident-a",
      { status: "investigating" },
      "operator@example.invalid",
      "2026-08-24T04:00:00.000Z",
    );
  });
  it("authenticates list and renders review-only artifacts through injected capabilities", async () => {
    const repository = {
      list: vi.fn(async () => ({ incidents: [summary()], truncated: false })),
      get: vi.fn(async () => incident()),
      update: vi.fn(),
    };
    const lookup = vi.fn(async () => ({
      email: "abuse@example.invalid",
      rdapUrl: "https://rdap.example.invalid/ip/192.0.2.10",
      role: "abuse" as const,
    }));
    expect(routes).toHaveLength(7);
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

  it.each(["admin", "operator", "viewer", null] as const)(
    "checks %s authority on every mutation",
    async (role) => {
      for (const [path, method, body] of [
        ["/incident-a", "PATCH", { status: "resolved" }],
        ["/incident-a/acknowledge", "POST", {}],
        ["/incident-a/resolve", "POST", {}],
      ] as const) {
        const update = vi.fn(async () => incident());
        const response = await handle(
          request(path, method, body),
          dependencies(
            { list: vi.fn(), get: vi.fn(async () => incident()), update },
            undefined,
            { email: "operator@example.invalid" },
            role,
          ),
        );
        expect(response?.status).toBe(role === "admin" || role === "operator" ? 200 : 403);
        expect(update).toHaveBeenCalledTimes(role === "admin" || role === "operator" ? 1 : 0);
      }
    },
  );

  it.each(["acknowledge", "resolve"])(
    "rejects tenant, actor, status and query input on %s",
    async (action) => {
      const update = vi.fn();
      const context = dependencies({ list: vi.fn(), get: vi.fn(), update });
      for (const body of [
        { tenantId: "tenant-b" },
        { actor: "forged" },
        { status: "open" },
        { note: " " },
        [],
        null,
      ]) {
        expect(
          (await handle(request(`/incident-a/${action}`, "POST", body), context))?.status,
        ).toBe(400);
      }
      expect(
        (await handle(request(`/incident-a/${action}?tenantId=tenant-b`, "POST", {}), context))
          ?.status,
      ).toBe(400);
      expect((await handle(request(`/incident-a/${action}`, "GET"), context))?.status).toBe(405);
      expect(update).not.toHaveBeenCalled();
    },
  );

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
  role: AccessRole | null = "operator",
) {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: vi.fn(async () =>
        role === null || typeof identity.email !== "string"
          ? identity
          : attachAccessAuthorization(identity, {
              identityKey: identity.email,
              role,
              source: "identity-role",
              bootstrapOpen: false,
            }),
      ),
    },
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
