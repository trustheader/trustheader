import { describe, expect, it, vi } from "vitest";

import {
  createLockdownVerifier,
  generatedLockdownRecords,
  handle,
  type LockdownStateStore,
  refreshLockdownPortfolio,
} from "../../src/api/modules/lockdown";
import type { Resolver } from "../../src/shared/resolver";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("non-sending lockdown API", () => {
  it("generates one closed record set without a publication operation", () => {
    expect(
      generatedLockdownRecords("example.invalid", "aggregate@reports.example.invalid"),
    ).toEqual([
      expect.objectContaining({ kind: "mx-null", name: "example.invalid", value: "0 ." }),
      expect.objectContaining({ kind: "spf", name: "example.invalid", value: "v=spf1 -all" }),
      expect.objectContaining({
        kind: "dmarc",
        name: "_dmarc.example.invalid",
        value:
          "v=DMARC1; p=reject; sp=reject; np=reject; rua=mailto:aggregate@reports.example.invalid",
      }),
    ]);
    expect(() =>
      generatedLockdownRecords("example.invalid", "aggregate@extra@reports.example.invalid"),
    ).toThrow(/report address/u);
  });

  it("returns a tenant-scoped instructions-only guide and disabled drift rule", async () => {
    const store = stateStore();
    const response = await handle(
      request("/api/v1/lockdown?policyDomain=EXAMPLE.INVALID"),
      dependencies({ lockdown: store }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        policyDomain: "example.invalid",
        eligible: true,
        publicationMode: "instructions-only",
        alerting: { ruleType: "lockdown-drift", enabledByDefault: false },
        verification: null,
      },
    });
    expect(store.loadDomain).toHaveBeenCalledWith("tenant-a", "example.invalid");
    expect(store.load).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("rejects missing authentication and malformed input before reading tenant state", async () => {
    const store = stateStore();
    const missingAuth = await handle(
      new Request("https://dashboard.example.invalid/api/v1/lockdown?policyDomain=example.invalid"),
      dependencies({ lockdown: store }),
    );
    expect(missingAuth?.status).toBe(401);

    for (const path of [
      "/api/v1/lockdown",
      "/api/v1/lockdown?policyDomain=example.invalid&policyDomain=other.invalid",
      "/api/v1/lockdown?policyDomain=not_a_domain",
      "/api/v1/lockdown?policyDomain=example.invalid&publish=true",
    ]) {
      expect((await handle(request(path), dependencies({ lockdown: store })))?.status).toBe(400);
    }
    expect(store.loadDomain).not.toHaveBeenCalled();
  });

  it("verifies and persists the observation without publishing DNS", async () => {
    const save = vi.fn<LockdownStateStore["save"]>(() => Promise.resolve());
    const verify = vi.fn(() =>
      Promise.resolve({
        policyDomain: "example.invalid",
        status: "locked" as const,
        checkedAt: "2026-08-24T12:00:00.000Z",
        stateChangedAt: "2026-08-24T12:00:00.000Z",
        observedMessageCount: 0,
        records: generatedLockdownRecords(
          "example.invalid",
          "aggregate@reports.example.invalid",
        ).map((record) => ({
          kind: record.kind,
          status: "matching" as const,
          observed: [record.value],
        })),
      }),
    );
    const response = await handle(
      request("/api/v1/lockdown/verify?policyDomain=example.invalid", "POST"),
      dependencies({ lockdown: stateStore({ save }), lockdownVerifier: { verify } }),
    );

    expect(response?.status).toBe(200);
    expect(verify).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      "aggregate@reports.example.invalid",
    );
    expect(save).toHaveBeenCalledWith("tenant-a", expect.objectContaining({ status: "locked" }));
    await expect(response?.json()).resolves.toMatchObject({
      data: { verification: { status: "locked" }, publicationMode: "instructions-only" },
    });
  });

  it("refuses verification unless the monitored domain is explicitly non-sending", async () => {
    const verify = vi.fn();
    const response = await handle(
      request("/api/v1/lockdown/verify?policyDomain=example.invalid", "POST"),
      dependencies({
        lockdown: stateStore({
          loadDomain: vi.fn(() =>
            Promise.resolve({
              intentionallyNonSending: false,
              isActive: true,
              reportAddress: "aggregate@reports.example.invalid",
            }),
          ),
        }),
        lockdownVerifier: { verify },
      }),
    );

    expect(response?.status).toBe(409);
    expect(verify).not.toHaveBeenCalled();
  });

  it("reports DMARC drift when test mode relaxes an otherwise matching reject policy", async () => {
    const verify = (tags: string) =>
      createLockdownVerifier({
        resolver: resolver({}, tags),
        observedMessageCount: async () => 0,
      }).verify("tenant-a", "example.invalid", "aggregate@reports.example.invalid");

    await expect(verify("; t=n")).resolves.toMatchObject({ status: "locked" });
    await expect(verify("; t = Y")).resolves.toMatchObject({
      status: "record-drift",
      records: expect.arrayContaining([
        expect.objectContaining({ kind: "dmarc", status: "mismatch" }),
      ]),
    });
  });

  it("keeps DNS uncertainty distinct from record drift", async () => {
    const verifier = createLockdownVerifier({
      resolver: resolver({ TXT: new Error("resolver unavailable") }),
      observedMessageCount: () => Promise.resolve(0),
      now: () => new Date("2026-08-24T12:00:00.000Z"),
    });

    await expect(
      verifier.verify("tenant-a", "example.invalid", "aggregate@reports.example.invalid"),
    ).resolves.toMatchObject({
      status: "unverified",
      observedMessageCount: 0,
      records: expect.arrayContaining([
        expect.objectContaining({ kind: "spf", status: "unverifiable" }),
        expect.objectContaining({ kind: "dmarc", status: "unverifiable" }),
      ]),
    });
  });

  it("classifies observed sending ahead of otherwise matching records", async () => {
    const observedMessageCount = vi.fn(() => Promise.resolve(3));
    const verifier = createLockdownVerifier({
      resolver: resolver({ TXT: new Error("resolver unavailable") }),
      observedMessageCount,
      now: () => new Date("2026-08-24T12:00:00.000Z"),
    });

    await expect(
      verifier.verify("tenant-a", "example.invalid", "aggregate@reports.example.invalid"),
    ).resolves.toMatchObject({
      status: "sending-observed",
      observedMessageCount: 3,
    });
    expect(observedMessageCount).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("bounds continuous portfolio verification and records unavailable domains honestly", async () => {
    const save = vi.fn<LockdownStateStore["save"]>(() => Promise.resolve());
    const store = stateStore({
      listEligible: vi.fn(() =>
        Promise.resolve([
          { policyDomain: "one.invalid", reportAddress: "one@reports.example.invalid" },
          { policyDomain: "two.invalid", reportAddress: "two@reports.example.invalid" },
        ]),
      ),
      save,
    });
    const verify = vi
      .fn()
      .mockResolvedValueOnce({
        policyDomain: "one.invalid",
        status: "locked",
        checkedAt: "2026-08-24T12:00:00.000Z",
        stateChangedAt: "2026-08-24T12:00:00.000Z",
        observedMessageCount: 0,
        records: [],
      })
      .mockRejectedValueOnce(new Error("resolver unavailable"));

    await expect(
      refreshLockdownPortfolio({ tenantId: "tenant-a", store, verifier: { verify }, limit: 2 }),
    ).resolves.toEqual({ checked: 1, unavailable: 1 });
    expect(store.listEligible).toHaveBeenCalledWith("tenant-a", 2);
    expect(verify).toHaveBeenNthCalledWith(
      1,
      "tenant-a",
      "one.invalid",
      "one@reports.example.invalid",
    );
    expect(verify).toHaveBeenNthCalledWith(
      2,
      "tenant-a",
      "two.invalid",
      "two@reports.example.invalid",
    );
    expect(save).toHaveBeenCalledTimes(1);
  });
});

function request(path: string, method = "GET") {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(overrides: Record<string, unknown>): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    ...overrides,
  } as ApiHandlerDependencies;
}

function stateStore(overrides: Partial<LockdownStateStore> = {}): LockdownStateStore {
  return {
    loadDomain: vi.fn(() =>
      Promise.resolve({
        intentionallyNonSending: true,
        isActive: true,
        reportAddress: "aggregate@reports.example.invalid",
      }),
    ),
    load: vi.fn(() => Promise.resolve(null)),
    save: vi.fn(() => Promise.resolve()),
    listEligible: vi.fn(() => Promise.resolve([])),
    ...overrides,
  };
}

function resolver(failures: Partial<Record<"MX" | "TXT", Error>>, extraTags = ""): Resolver {
  return {
    query: vi.fn(async (name, type) => {
      const failure = failures[type === "MX" ? "MX" : "TXT"];
      if (failure !== undefined) throw failure;
      const data =
        type === "MX"
          ? [{ name, type: 15, TTL: 60, data: "0 ." }]
          : [
              {
                name,
                type: 16,
                TTL: 60,
                data: name.startsWith("_dmarc.")
                  ? `v=DMARC1; p=reject; sp=reject; np=reject; rua=mailto:aggregate@reports.example.invalid${extraTags}`
                  : "v=spf1 -all",
              },
            ];
      return {
        transport: "json" as const,
        resolver: "primary" as const,
        message: { Status: 0, Answer: data },
      };
    }),
  };
}
