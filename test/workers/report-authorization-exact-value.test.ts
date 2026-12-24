import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { ExactValueDnsPublisher } from "../../src/dns/exact-value-publisher";
import {
  applyExactValue,
  type ExactValueDnsOperation,
  proofHostedSpfFixtureTeardown,
  proofScratchWrite,
  proofTeardown,
  writeMtaStsDiscovery,
} from "../../src/workers/report-authorization-dns";
import { migratedDatabase } from "../support/migrated-database";

const tenantId = "tenant-a";
const reportingDomain = "reports.example.invalid";
const operation = {
  operationId: "01K3C000000000000000000001",
  tenantId,
  name: `_record.${reportingDomain}`,
  type: "TXT",
  expectedCurrent: ["old"],
  proposed: ["new"],
} satisfies ExactValueDnsOperation;

describe("report-authorization exact-value state machine", () => {
  it("publishes hosted MTA-STS discovery only beneath the configured reporting zone", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current: readonly string[] = [];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };

    await expect(
      writeMtaStsDiscovery(
        environment(database) as never,
        { tenantId },
        { domain: "customer.example.invalid", policyId: "0123456789abcdef" },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });
    expect(replace).toHaveBeenCalledWith(
      `_mta-sts.customer.example.invalid.${reportingDomain}`,
      "TXT",
      [],
      ["v=STSv1; id=0123456789abcdef"],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    sqlite.close();
  });

  it("removes hosted MTA-STS discovery through the same exact-value state machine", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current: readonly string[] = ["v=STSv1; id=0123456789abcdef"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };

    await expect(
      writeMtaStsDiscovery(
        environment(database) as never,
        { tenantId },
        { domain: "customer.example.invalid", policyId: null },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });
    expect(replace.mock.calls[0]?.[3]).toEqual([]);
    sqlite.close();
  });

  it("requires matching primary and secondary recursive read-back before recording success", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const originalFetch = globalThis.fetch;
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(txtWireResponse("new"), { status: 200 })),
    );
    globalThis.fetch = fetch;

    try {
      await expect(
        applyExactValue(environment(database) as never, { tenantId }, operation, {
          createPublisher: vi.fn(() => ({
            read: async () => ["old"],
            replace: async () => "applied" as const,
          })),
        }),
      ).resolves.toEqual({ status: "verified" });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
        "resolver-one.example.invalid",
        "resolver-two.example.invalid",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it("does not verify when either recursive resolver returns a DNS failure status", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(txtWireResponse("", 2), { status: 200 })),
    );
    try {
      await expect(
        applyExactValue(environment(database) as never, { tenantId }, operation, {
          createPublisher: vi.fn(() => ({
            read: async () => ["old"],
            replace: async () => "applied" as const,
          })),
        }),
      ).resolves.toEqual({ status: "unavailable" });
      expect(state(sqlite)).toMatchObject({ state: "published" });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it.each([
    ["truncated", 0x8200],
    ["not a response", 0x0000],
  ])("does not verify a %s empty DNS packet", async (_label, flags) => {
    const sqlite = schema();
    const database = d1(sqlite);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(txtWireResponse("", 0, flags), { status: 200 })),
    );
    try {
      await expect(
        applyExactValue(environment(database) as never, { tenantId }, operation, {
          createPublisher: vi.fn(() => ({
            read: async () => ["old"],
            replace: async () => "applied" as const,
          })),
        }),
      ).resolves.toEqual({ status: "unavailable" });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it("does not verify mismatched recursive TXT values", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof globalThis.fetch>((url) => {
      const value = new URL(String(url)).hostname.includes("one") ? "new" : "different";
      return Promise.resolve(new Response(txtWireResponse(value), { status: 200 }));
    });
    try {
      await expect(
        applyExactValue(environment(database) as never, { tenantId }, operation, {
          createPublisher: vi.fn(() => ({
            read: async () => ["old"],
            replace: async () => "applied" as const,
          })),
        }),
      ).resolves.toEqual({ status: "unavailable" });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it("accepts successful recursive NXDOMAIN as an empty read-back", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(txtWireResponse("", 3), { status: 200 })),
    );
    try {
      await expect(
        proofTeardown(
          { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name } as never,
          { tenantId },
          { name: operation.name, type: "TXT" },
          {
            createPublisher: vi.fn(() => ({
              read: async () => ["old"],
              replace: async () => "applied" as const,
            })),
          },
        ),
      ).resolves.toEqual({ status: "verified" });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  it("derives a staged fixture target from durable state and removes only its exact active RR", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const policyDomain = `fixture.${reportingDomain}`;
    const targetName = `h-${"a".repeat(24)}._spf.${reportingDomain}`;
    const portableRecord = "v=spf1 ip4:8.8.8.0/24 -all";
    seedHostedSpfFixture(sqlite, { policyDomain, targetName, portableRecord });
    let currentTarget = [portableRecord];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (name, _type, expected, proposed) => {
        if (name !== targetName || !same(expected, currentTarget) || proposed.length !== 0)
          return "stale-current";
        currentTarget = [];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async (name: string) => (name === policyDomain ? [portableRecord] : currentTarget),
        replace,
      })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: currentTarget })),
    };

    await expect(
      proofHostedSpfFixtureTeardown(
        {
          ...environment(database),
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: policyDomain,
        } as never,
        { tenantId },
        { policyDomain },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });

    expect(replace).toHaveBeenCalledWith(
      targetName,
      "TXT",
      [portableRecord],
      [],
      expect.anything(),
    );
    expect(runtime.readBack).toHaveBeenCalledTimes(1);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM hosted_spf_target WHERE tenant_id = ? AND target_id = ?",
        )
        .get(tenantId, targetName),
    ).toEqual({ count: 1 });
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM hosted_spf_portability_bundle WHERE tenant_id = ? AND target_id = ?",
        )
        .get(tenantId, targetName),
    ).toEqual({ count: 1 });
    expect(
      sqlite
        .prepare(
          "SELECT expected_current_json, proposed_json, state FROM dns_operation WHERE name = ?",
        )
        .get(targetName),
    ).toEqual({
      expected_current_json: JSON.stringify([portableRecord]),
      proposed_json: JSON.stringify([]),
      state: "read-back-ok",
    });
    sqlite.close();
  });

  it("resumes a published hosted-SPF teardown through read-back without a second mutation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const policyDomain = `fixture.${reportingDomain}`;
    const targetName = `h-${"c".repeat(24)}._spf.${reportingDomain}`;
    const portableRecord = "v=spf1 ip4:8.8.8.0/24 -all";
    seedHostedSpfFixture(sqlite, { policyDomain, targetName, portableRecord });
    let currentTarget = [portableRecord];
    let readBackAttempt = 0;
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (name, _type, expected, proposed) => {
        if (name !== targetName || !same(expected, currentTarget) || proposed.length !== 0)
          return "stale-current";
        currentTarget = [];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async (name: string) => (name === policyDomain ? [portableRecord] : currentTarget),
        replace,
      })),
      readBack: vi.fn(async () => {
        readBackAttempt += 1;
        if (readBackAttempt === 1) throw new Error("synthetic read-back failure");
        return { status: "verified" as const, values: currentTarget };
      }),
    };
    const env = {
      ...environment(database),
      HOSTED_SPF_PROOF_PARENT_ALLOWLIST: policyDomain,
    };

    await expect(
      proofHostedSpfFixtureTeardown(env as never, { tenantId }, { policyDomain }, runtime),
    ).resolves.toEqual({ status: "unavailable", stage: "read-back" });
    expect(state(sqlite)).toMatchObject({ state: "published", attempts: 1 });

    await expect(
      proofHostedSpfFixtureTeardown(env as never, { tenantId }, { policyDomain }, runtime),
    ).resolves.toEqual({ status: "verified" });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(runtime.readBack).toHaveBeenCalledTimes(2);
    expect(state(sqlite)).toMatchObject({ state: "read-back-ok", attempts: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toMatchObject({
      count: 1,
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({ count: 1 });
    sqlite.close();
  });

  it("identifies an unavailable fixture-parent read before attempting teardown", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const policyDomain = `fixture.${reportingDomain}`;
    const targetName = `h-${"d".repeat(24)}._spf.${reportingDomain}`;
    const portableRecord = "v=spf1 ip4:8.8.8.0/24 -all";
    seedHostedSpfFixture(sqlite, { policyDomain, targetName, portableRecord });
    const replace = vi.fn();
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async () => Promise.reject(new Error("synthetic parent read failure")),
        replace,
      })),
      readBack: vi.fn(),
    };

    await expect(
      proofHostedSpfFixtureTeardown(
        {
          ...environment(database),
          HOSTED_SPF_PROOF_PARENT_ALLOWLIST: policyDomain,
        } as never,
        { tenantId },
        { policyDomain },
        runtime,
      ),
    ).resolves.toEqual({ status: "unavailable", stage: "parent-read" });
    expect(replace).not.toHaveBeenCalled();
    expect(runtime.readBack).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("fails closed when the configured fixture parent or its provider value is not exact", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const policyDomain = `fixture.${reportingDomain}`;
    const targetName = `h-${"b".repeat(24)}._spf.${reportingDomain}`;
    const portableRecord = "v=spf1 ip4:8.8.8.0/24 -all";
    seedHostedSpfFixture(sqlite, { policyDomain, targetName, portableRecord });
    const replace = vi.fn();
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async () => ["v=spf1 include:still-referenced.example.invalid -all"],
        replace,
      })),
      readBack: vi.fn(),
    };
    const env = {
      ...environment(database),
      HOSTED_SPF_PROOF_PARENT_ALLOWLIST: `other.${reportingDomain}`,
    };

    await expect(
      proofHostedSpfFixtureTeardown(env as never, { tenantId }, { policyDomain }, runtime),
    ).resolves.toEqual({ status: "denied" });
    await expect(
      proofHostedSpfFixtureTeardown(
        { ...env, HOSTED_SPF_PROOF_PARENT_ALLOWLIST: policyDomain } as never,
        { tenantId },
        { policyDomain },
        runtime,
      ),
    ).resolves.toEqual({ status: "stale-current" });
    expect(replace).not.toHaveBeenCalled();
    expect(runtime.readBack).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("continues read-back when a concurrent caller has already marked the operation published", async () => {
    const sqlite = schema();
    const database = d1(sqlite, { advancePublishedOnce: true });
    const readBack = vi.fn(async () => ({ status: "verified" as const, values: ["new"] }));

    await expect(
      applyExactValue(environment(database) as never, { tenantId }, operation, {
        createPublisher: vi.fn(() => ({
          read: async () => ["old"],
          replace: async () => "applied" as const,
        })),
        readBack,
      }),
    ).resolves.toEqual({ status: "verified" });
    expect(readBack).toHaveBeenCalledOnce();
    expect(state(sqlite)).toMatchObject({ state: "read-back-ok" });
    sqlite.close();
  });

  it("resumes a crash after provider publication, avoids I/O after verification, and denies conflicting reuse", async () => {
    const sqlite = schema();
    const database = d1(sqlite, { failPublishedOnce: true });
    let current = ["old"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const readBack = vi.fn(async () => ({ status: "verified" as const, values: current }));
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack,
    };
    const env = environment(database);

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "reserved", attempts: 1 });

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(state(sqlite)).toMatchObject({ state: "read-back-ok", attempts: 2 });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({ count: 1 });

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "already-verified",
    });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);

    await expect(
      applyExactValue(
        env as never,
        { tenantId },
        { ...operation, proposed: ["different"] },
        runtime,
      ),
    ).resolves.toEqual({ status: "conflict" });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);

    await expect(
      applyExactValue(
        env as never,
        { tenantId },
        { ...operation, operationId: `proof:${operation.operationId}` },
        runtime,
      ),
    ).resolves.toEqual({ status: "denied" });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("denies an outside-zone name before provider or resolver I/O", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const readBack = vi.fn(() => {
      throw new Error("resolver must remain unreachable");
    });

    await expect(
      applyExactValue(
        environment(database) as never,
        { tenantId },
        { ...operation, operationId: "01K3C000000000000000000002", name: "outside.invalid" },
        { createPublisher, readBack },
      ),
    ).resolves.toEqual({ status: "denied" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(readBack).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT reason FROM dns_operation_denial").get()).toMatchObject({
      reason: "tenant-or-zone-denied",
    });
    sqlite.close();
  });

  it("writes only an allowlisted in-zone scratch record through a proof-marked reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });
    expect(current).toEqual(["scratch"]);
    expect(sqlite.prepare("SELECT operation_id FROM dns_operation").get()).toMatchObject({
      operation_id: expect.stringMatching(/^proof:[0-9A-HJKMNP-TV-Z]{26}$/u),
    });
    expect(sqlite.prepare("SELECT operation_id FROM dns_operation_ledger").get()).toMatchObject({
      operation_id: expect.stringMatching(/^proof:[0-9A-HJKMNP-TV-Z]{26}$/u),
    });
    sqlite.close();
  });

  it("refuses a proof while an ordinary operation is active on the same target", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("synthetic unavailable provider");
    });
    await expect(
      applyExactValue(environment(database) as never, { tenantId }, operation, {
        createPublisher,
      }),
    ).resolves.toEqual({ status: "unavailable" });
    expect(state(sqlite)).toMatchObject({ state: "reserved" });

    const proofPublisher = vi.fn(() => {
      throw new Error("proof provider must remain unreachable");
    });
    await expect(
      proofScratchWrite(
        { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name } as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher: proofPublisher },
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(proofPublisher).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("refuses an ordinary operation while a proof operation is active on the same target", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const proofRuntime = {
      createPublisher: vi.fn(() => ({
        read: async () => ["old"],
        replace: async () => {
          throw new Error("synthetic unavailable provider");
        },
      })),
    };
    await expect(
      proofScratchWrite(
        { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name } as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        proofRuntime,
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(state(sqlite)).toMatchObject({ state: "reserved" });

    const ordinaryPublisher = vi.fn(() => {
      throw new Error("ordinary provider must remain unreachable");
    });
    await expect(
      applyExactValue(environment(database) as never, { tenantId }, operation, {
        createPublisher: ordinaryPublisher,
      }),
    ).resolves.toEqual({ status: "conflict" });
    expect(ordinaryPublisher).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("rejects empty, outside-zone, and non-allowlisted proof targets before provider I/O", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const env = environment(database);

    for (const input of [
      { name: operation.name, type: "TXT" as const, value: "scratch" },
      { name: "outside.invalid", type: "TXT" as const, value: "scratch" },
    ]) {
      await expect(
        proofScratchWrite(env as never, { tenantId }, input, { createPublisher }),
      ).resolves.toEqual({
        status: "denied",
      });
    }
    expect(createPublisher).not.toHaveBeenCalled();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_denial").get(),
    ).toMatchObject({
      count: 2,
    });

    await expect(
      proofScratchWrite(
        { ...env, DNS_PROOF_ALLOWLIST: "other.example.invalid" } as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "denied" });
    await expect(
      proofTeardown(
        { ...env, DNS_PROOF_ALLOWLIST: "other.example.invalid" } as never,
        { tenantId },
        { name: operation.name, type: "TXT" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "denied" });
    expect(createPublisher).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("tears down an allowlisted record through a separate proof-marked reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["scratch"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofTeardown(env as never, { tenantId }, { name: operation.name, type: "TXT" }, runtime),
    ).resolves.toEqual({
      status: "verified",
    });
    expect(current).toEqual([]);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    sqlite.close();
  });

  it("refuses a teardown proposal while a different proof proposal remains active", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    const createPublisher = vi.fn(() => ({
      read: vi.fn(async () => current),
      replace: vi.fn(async (_name, _type, _expected, proposed) => {
        current = [...proposed];
        return "applied" as const;
      }),
    }));
    const runtime = {
      createPublisher,
      readBack: vi.fn(async () => ({ status: "unavailable" as const })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        runtime,
      ),
    ).resolves.toEqual({ status: "unavailable" });
    await expect(
      proofTeardown(env as never, { tenantId }, { name: operation.name, type: "TXT" }, runtime),
    ).resolves.toEqual({ status: "unavailable" });
    // The scratch write constructs one publisher for its current-value preflight
    // and one for the reserved mutation. Teardown must not construct another.
    expect(createPublisher).toHaveBeenCalledTimes(2);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({ count: 1 });
    sqlite.close();
  });

  it("fails proof preflight without resolver configuration before provider read or reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const {
      DNS_RESOLVER_PRIMARY: _primary,
      DNS_RESOLVER_SECONDARY: _secondary,
      ...env
    } = {
      ...environment(database),
      DNS_PROOF_ALLOWLIST: operation.name,
    };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toMatchObject({
      count: 0,
    });
    sqlite.close();
  });

  it("fails an invalid resolver endpoint before provider read or reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const env = {
      ...environment(database),
      DNS_PROOF_ALLOWLIST: operation.name,
      DNS_RESOLVER_PRIMARY: "not-a-valid-url",
    };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toMatchObject({
      count: 0,
    });
    sqlite.close();
  });

  it("audits malformed proof RPC input without throwing", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(proofScratchWrite(env as never, { tenantId }, null)).resolves.toEqual({
      status: "denied",
    });
    await expect(proofTeardown(env as never, { tenantId }, null)).resolves.toEqual({
      status: "denied",
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_denial").get(),
    ).toMatchObject({ count: 2 });
    sqlite.close();
  });

  it("recovers the existing reserved proof operation instead of creating a second proof marker", async () => {
    const sqlite = schema();
    const database = d1(sqlite, { failPublishedOnce: true });
    let current = ["old"];
    const read = vi.fn(async () => current);
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "reserved", attempts: 1 });
    sqlite
      .prepare(
        "UPDATE dns_operation SET proof_lease_expires_at = ? WHERE operation_id LIKE 'proof:%'",
      )
      .run(new Date(Date.now() - 60_000).toISOString());

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({
      count: 1,
    });
    expect(read).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("clears an ambiguous provider lease and reconciles an already-applied retry", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    let batchWrites = 0;
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        batchWrites += 1;
        current = [...proposed];
        throw new Error("synthetic timeout after provider acceptance");
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(
      sqlite
        .prepare(
          "SELECT state, last_error, proof_lease_token, proof_lease_expires_at FROM dns_operation",
        )
        .get(),
    ).toMatchObject({
      state: "reserved",
      last_error: "provider-outcome-ambiguous",
      proof_lease_token: null,
      proof_lease_expires_at: null,
    });

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(batchWrites).toBe(1);
    expect(replace).toHaveBeenCalledTimes(2);
    expect(state(sqlite)).toMatchObject({ state: "read-back-ok", attempts: 2 });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({ count: 1 });
    sqlite.close();
  });

  it("leases a reserved proof so concurrent retries call the provider at most once", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    const results = await Promise.all([
      proofScratchWrite(env as never, { tenantId }, input, runtime),
      proofScratchWrite(env as never, { tenantId }, input, runtime),
    ]);

    expect(results).toContainEqual({ status: "verified" });
    // A retry that finds the operation already published finishes its read-back, so both may verify.
    for (const { status } of results) {
      expect(["verified", "already-verified", "unavailable"]).toContain(status);
    }
    expect(replace).toHaveBeenCalledTimes(1);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({ count: 1 });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({ count: 1 });
    sqlite.close();
  });

  it.each([
    { finished: "completely", heldStatus: "unavailable" },
    { finished: "up to its read-back", heldStatus: "verified" },
  ])(
    "calls the provider once when a concurrent proof runs $finished during a provider read",
    async ({ finished, heldStatus }) => {
      const sqlite = schema();
      const database = d1(sqlite);
      let current = ["old"];
      const heldRead = Promise.withResolvers<void>();
      const readStarted = Promise.withResolvers<void>();
      const heldReadBack = Promise.withResolvers<void>();
      const readBackStarted = Promise.withResolvers<void>();
      const read = vi
        .fn<ExactValueDnsPublisher["read"]>(async () => current)
        .mockImplementationOnce(async () => {
          const observed = current;
          readStarted.resolve();
          await heldRead.promise;
          return observed;
        });
      const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
        async (_name, _type, expected, proposed) => {
          if (same(current, proposed)) return "already-applied";
          if (!same(current, expected)) return "stale-current";
          current = [...proposed];
          return "applied";
        },
      );
      const readBack = vi
        .fn(async () => ({ status: "verified" as const, values: current }))
        .mockImplementationOnce(async () => {
          readBackStarted.resolve();
          await heldReadBack.promise;
          return { status: "verified" as const, values: current };
        });
      const runtime = { createPublisher: () => ({ read, replace }), readBack };
      const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
      const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

      const held = proofScratchWrite(env as never, { tenantId }, input, runtime);
      await readStarted.promise;
      const other = proofScratchWrite(env as never, { tenantId }, input, runtime);
      await readBackStarted.promise;
      if (finished === "completely") {
        heldReadBack.resolve();
        await other;
      }
      heldRead.resolve();
      const heldResult = await held;
      heldReadBack.resolve();

      expect(replace).toHaveBeenCalledTimes(1);
      expect(heldResult).toEqual({ status: heldStatus });
      await expect(other).resolves.toEqual({ status: "verified" });
      expect(sqlite.prepare("SELECT state FROM dns_operation").all()).toMatchObject([
        { state: "read-back-ok" },
      ]);
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
      ).toMatchObject({ count: 1 });
      sqlite.close();
    },
  );

  it("resumes an existing published proof operation through read-back with one ledger row", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    let readBackAttempt = 0;
    const read = vi.fn(async () => current);
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read, replace })),
      readBack: vi.fn(async () => {
        readBackAttempt += 1;
        return readBackAttempt === 1
          ? { status: "unavailable" as const }
          : { status: "verified" as const, values: current };
      }),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "published", attempts: 1 });

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({
      count: 1,
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("does not call recursive readBack before writing MTA-STS discovery so recursive caches are not self-poisoned", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const events: string[] = [];
    let current: readonly string[] = [];
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async () => {
          events.push("authoritative-read");
          return current;
        },
        replace: async (
          _name: string,
          _type: string,
          expected: readonly string[],
          proposed: readonly string[],
        ) => {
          events.push("replace");
          if (!same(current, expected)) return "stale-current" as const;
          current = [...proposed];
          return "applied" as const;
        },
      })),
      readBack: vi.fn(async () => {
        events.push("recursive-readback");
        return { status: "verified" as const, values: current };
      }),
    };

    await expect(
      writeMtaStsDiscovery(
        environment(database) as never,
        { tenantId },
        { domain: "nocachepoison.example.invalid", policyId: "abcdef0123456789" },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });
    expect(events).toEqual(["authoritative-read", "replace", "recursive-readback"]);
    sqlite.close();
  });

  it("expires a stale published dns_operation lock instead of permanently conflicting", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const staleTimestamp = new Date(Date.now() - 15 * 60 * 1_000).toISOString();
    sqlite
      .prepare(
        `INSERT INTO dns_operation
           (operation_id, tenant_id, canonical_fingerprint, name, record_type,
            expected_current_json, proposed_json, first_attempt_at, state, attempts)
         VALUES ('01K3C000000000000000000099', ?, 'stale-fp', ?, 'TXT', '[]', '["old"]', ?, 'published', 1)`,
      )
      .run(tenantId, operation.name, staleTimestamp);

    let current: readonly string[] = ["old"];
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async () => current,
        replace: async (
          _name: string,
          _type: string,
          expected: readonly string[],
          proposed: readonly string[],
        ) => {
          if (!same(current, expected)) return "stale-current" as const;
          current = [...proposed];
          return "applied" as const;
        },
      })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };

    await expect(
      applyExactValue(environment(database) as never, { tenantId }, operation, runtime),
    ).resolves.toEqual({ status: "verified" });
    expect(
      sqlite
        .prepare("SELECT state, last_error FROM dns_operation WHERE operation_id = ?")
        .get("01K3C000000000000000000099"),
    ).toEqual({ state: "failed", last_error: "stale-lock-expired" });
    sqlite.close();
  });

  it("accepts UUID v4 operationId values consistently with managed-records", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const uuidOperation: ExactValueDnsOperation = {
      ...operation,
      operationId: "550e8400-e29b-41d4-a716-446655440000",
    };
    const runtime = {
      createPublisher: vi.fn(() => ({
        read: async () => ["old"],
        replace: async () => "applied" as const,
      })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: ["new"] })),
    };

    await expect(
      applyExactValue(environment(database) as never, { tenantId }, uuidOperation, runtime),
    ).resolves.toEqual({ status: "verified" });
    sqlite.close();
  });
});

function txtWireResponse(value: string, status = 0, flags = 0x8000 | status): Uint8Array {
  const encoded = new TextEncoder().encode(value);
  const answerCount = status === 0 ? 1 : 0;
  const questionName = dnsWireName(operation.name);
  const questionLength = questionName.length + 4;
  const response = new Uint8Array(
    12 + questionLength + (answerCount === 1 ? 13 + encoded.length : 0),
  );
  const view = new DataView(response.buffer);
  view.setUint16(2, flags);
  view.setUint16(4, 1);
  view.setUint16(6, answerCount);
  response.set(questionName, 12);
  view.setUint16(12 + questionName.length, 16);
  view.setUint16(14 + questionName.length, 1);
  if (answerCount === 1) {
    let offset = 12 + questionLength;
    view.setUint16(offset, 0xc00c);
    offset += 2;
    view.setUint16(offset, 16);
    view.setUint16(offset + 2, 1);
    view.setUint32(offset + 4, 300);
    view.setUint16(offset + 8, encoded.length + 1);
    response[offset + 10] = encoded.length;
    response.set(encoded, offset + 11);
  }
  return response;
}

function dnsWireName(name: string): Uint8Array {
  const labels = name.split(".").map((label) => new TextEncoder().encode(label));
  const result = new Uint8Array(labels.reduce((length, label) => length + label.length + 1, 1));
  let offset = 0;
  for (const label of labels) {
    result[offset] = label.length;
    result.set(label, offset + 1);
    offset += label.length + 1;
  }
  return result;
}

function schema(): DatabaseSync {
  const sqlite = migratedDatabase();
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Synthetic tenant", "2026-08-26T00:00:00.000Z");
  return sqlite;
}

function seedHostedSpfFixture(
  sqlite: DatabaseSync,
  input: { policyDomain: string; targetName: string; portableRecord: string },
) {
  const at = "2026-08-30T00:00:00.000Z";
  const revisionId = "01K3C0000000000000000000HS";
  sqlite.exec(
    `INSERT INTO monitored_domain
       (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
     VALUES ('tenant-a', '${input.policyDomain}', '${at}', 'central', 'fixture-token', 1);
     INSERT INTO hosted_spf_target
       (tenant_id, target_id, policy_domain, desired_revision_id, active_revision_id,
        status, created_at, updated_at, last_verified_at, stale_at, failure_code)
     VALUES ('tenant-a', '${input.targetName}', '${input.policyDomain}', '${revisionId}', '${revisionId}',
             'active', '${at}', '${at}', '${at}', NULL, NULL);
     INSERT INTO hosted_spf_revision
       (tenant_id, revision_id, target_id, source_cidrs_json, txt_value, txt_sha256, ttl,
        parent_spf_before, parent_spf_after, graph_proof_sha256, graph_lookup_count_before,
        graph_lookup_count_after, graph_void_lookup_count, previous_active_revision_id,
        requested_at, requested_by, activated_at)
     VALUES ('tenant-a', '${revisionId}', '${input.targetName}', '["8.8.8.0/24"]', '${input.portableRecord}',
             'fixture-sha', 300, 'v=spf1 -all', 'v=spf1 include:${input.targetName} -all',
             'fixture-graph', 0, 1, 0, NULL, '${at}', 'fixture-actor', '${at}');
     INSERT INTO hosted_spf_portability_bundle
       (tenant_id, target_id, portable_record, staged_at, cleanup_after, customer_confirmed_at, cleaned_at)
     VALUES ('tenant-a', '${input.targetName}', '${input.portableRecord}', '${at}',
             '2026-09-29T00:00:00.000Z', NULL, NULL);`,
  );
}

function environment(database: D1Database) {
  return {
    DB: database,
    REPORTING_DOMAIN: reportingDomain,
    REPORT_AUTH_DNS_TOKEN: "test-token",
    REPORT_AUTH_ZONE_ID: "test-zone",
    DNS_RESOLVER_PRIMARY: "https://resolver-one.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver-two.example.invalid/dns-query",
  };
}

function state(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT state, attempts FROM dns_operation").get();
}

function same(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}

function d1(
  sqlite: DatabaseSync,
  options: { failPublishedOnce?: boolean; advancePublishedOnce?: boolean } = {},
): D1Database {
  let failPublishedOnce = options.failPublishedOnce === true;
  let advancePublishedOnce = options.advancePublishedOnce === true;
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const wrapped = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          return wrapped;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings), success: true });
        },
        run() {
          if (failPublishedOnce && sql.includes("SET state = 'published'")) {
            failPublishedOnce = false;
            return Promise.reject(new Error("synthetic crash after provider publication"));
          }
          if (advancePublishedOnce && sql.includes("SET state = 'published'")) {
            advancePublishedOnce = false;
            sqlite
              .prepare(
                "UPDATE dns_operation SET state = 'published' WHERE operation_id = ? AND tenant_id = ?",
              )
              .run(bindings[0] as SQLInputValue, bindings[1] as SQLInputValue);
            return Promise.resolve({ success: true, meta: { changes: 0 }, results: [] });
          }
          const result = statement.run(...bindings);
          return Promise.resolve({
            success: true,
            meta: { changes: Number(result.changes) },
            results: [],
          });
        },
      };
      return wrapped;
    },
    async batch(statements: D1PreparedStatement[]) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
}
