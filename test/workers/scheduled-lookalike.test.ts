import { describe, expect, it, vi } from "vitest";
import { runScheduledLookalikeMonitoring } from "../../src/coordination/lookalike";

vi.mock("../../src/assessment/checks/dmarc/public-suffix", async (importOriginal) => {
  const suffix =
    await importOriginal<typeof import("../../src/assessment/checks/dmarc/public-suffix")>();
  return {
    ...suffix,
    loadPublicSuffixIndex: async () =>
      suffix.decodePublicSuffixIndex(suffix.buildPublicSuffixIndex("invalid\n")),
  };
});

function syntheticEnvironment(
  domains: readonly string[],
  overrides: {
    readonly maxDomains?: string;
    readonly queryBudget?: string;
    readonly communityEndpoint?: string;
  } = {},
) {
  const kv = new Map<string, string>();
  const database = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bound = values;
          return statement;
        },
        async all() {
          if (sql.includes("FROM monitored_domain")) {
            const hasAfter = sql.includes("AND domain > ?");
            const after = hasAfter ? String(bound[1]) : null;
            const limit = Number(hasAfter ? bound[2] : bound[1]);
            const sorted = [...domains].sort();
            const filtered = after === null ? sorted : sorted.filter((domain) => domain > after);
            return { results: filtered.slice(0, limit).map((domain) => ({ domain })) };
          }
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;

  const cache = {
    async get(key: string, type?: string) {
      const value = kv.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async delete(key: string) {
      kv.delete(key);
    },
  } as unknown as KVNamespace;

  const referenceData = {} as unknown as R2Bucket;

  return {
    kv,
    env: {
      DB: database,
      CACHE: cache,
      REFERENCE_DATA: referenceData,
      DEFAULT_TENANT_ID: "tenant-synthetic",
      LOOKALIKE_ENABLED: "true",
      LOOKALIKE_MAX_DOMAINS: overrides.maxDomains ?? "6",
      LOOKALIKE_CT_QUERY_BUDGET: overrides.queryBudget ?? "16",
      ...(overrides.communityEndpoint === undefined
        ? {}
        : { LOOKALIKE_COMMUNITY_ENDPOINT: overrides.communityEndpoint }),
    },
  };
}

describe("scheduled lookalike per-invocation budget", () => {
  it("wakes alert evaluation once per tenant after persisting new lookalike findings", async () => {
    const { env } = syntheticEnvironment(["alpha.invalid", "beta.invalid"], { queryBudget: "2" });
    const writes: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      return Response.json(
        url.searchParams.has("after")
          ? []
          : [
              {
                id: "issuance-1",
                tbs_sha256: "tbs-1",
                dns_names: [url.searchParams.get("domain")],
                not_before: "2026-08-20T11:00:00Z",
                not_after: "2026-09-20T11:00:00Z",
              },
            ],
      );
    });
    env.DB.batch = async () => {
      writes.push("write");
      return [];
    };
    const summary = await runScheduledLookalikeMonitoring(env, {
      now: () => Date.parse("2026-08-20T12:00:00Z"),
      fetcher,
      minIntervalMs: 0,
      scheduleAlertEvaluation: async (tenantId) => {
        writes.push(tenantId);
      },
    });
    expect(summary).toMatchObject({ findings: 2, failedDomains: 0 });
    expect(writes).toEqual(["write", "write", "tenant-synthetic"]);
  });

  it("shares LOOKALIKE_CT_QUERY_BUDGET across all scheduled domains without exceeding the cap", async () => {
    const domains = [
      "alpha.invalid",
      "bravo.invalid",
      "charlie.invalid",
      "delta.invalid",
      "echo.invalid",
      "foxtrot.invalid",
    ];
    const { env, kv } = syntheticEnvironment(domains, { maxDomains: "6", queryBudget: "16" });
    const requestedCandidates: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/issuances") {
        requestedCandidates.push(url.searchParams.get("domain") ?? "");
        return new Response("[]", { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await runScheduledLookalikeMonitoring(env, {
        fetcher,
        minIntervalMs: 0,
      });

      expect(summary).toMatchObject({
        enabled: true,
        domainsExamined: 6,
        queriesExecuted: 16,
        unavailableQueries: 0,
        failedDomains: 0,
        stoppedByBudget: false,
        nextDomainCursor: "foxtrot.invalid",
      });
      expect(requestedCandidates).toHaveLength(16);
      // 16 queries split across 6 domains: 3, 3, 3, 3, 2, 2.
      const cursorOffsets = domains.map((domain) => {
        const raw = kv.get(`lookalike:cursor:v1:tenant-synthetic:${encodeURIComponent(domain)}`);
        return (JSON.parse(raw ?? "{}") as { nextStartAt?: number }).nextStartAt;
      });
      expect(cursorOffsets).toEqual([3, 3, 3, 3, 2, 2]);
    } finally {
      logs.mockRestore();
    }
  });

  it("advances the domain schedule cursor cleanly when query budget is smaller than the domain page", async () => {
    const domains = ["alpha.invalid", "bravo.invalid", "charlie.invalid", "delta.invalid"];
    const { env } = syntheticEnvironment(domains, { maxDomains: "4", queryBudget: "2" });
    const fetcher = vi.fn<typeof fetch>(async () => new Response("[]", { status: 200 }));
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const first = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(first).toMatchObject({
        domainsExamined: 2,
        queriesExecuted: 2,
        stoppedByBudget: false,
        nextDomainCursor: "bravo.invalid",
      });

      const second = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(second).toMatchObject({
        domainsExamined: 2,
        queriesExecuted: 2,
        stoppedByBudget: false,
        nextDomainCursor: null,
      });
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      logs.mockRestore();
    }
  });

  it("keeps wall-clock budget exhaustion distinct from normal query-budget completion", async () => {
    const domains = ["alpha.invalid", "bravo.invalid", "charlie.invalid"];
    const { env } = syntheticEnvironment(domains, { maxDomains: "3", queryBudget: "6" });
    let clock = 1_700_000_000_000;
    const fetcher = vi.fn<typeof fetch>(async () => {
      clock += 25_000;
      return new Response("[]", { status: 200 });
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await runScheduledLookalikeMonitoring(env, {
        fetcher,
        minIntervalMs: 0,
        now: () => clock,
        wallClockBudgetMs: 45_000,
      });

      expect(summary.stoppedByBudget).toBe(true);
      expect(summary.domainsExamined).toBe(1);
      expect(summary.nextDomainCursor).toBe("alpha.invalid");
    } finally {
      logs.mockRestore();
    }
  });

  it("runs primary CT queries and optional community supplement concurrently", async () => {
    const { env } = syntheticEnvironment(["alpha.invalid"], {
      maxDomains: "1",
      queryBudget: "1",
      communityEndpoint: "https://community.example.invalid/",
    });
    const started: string[] = [];
    const primaryGate = Promise.withResolvers<void>();
    const communityGate = Promise.withResolvers<void>();
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "community.example.invalid") {
        started.push("community");
        if (started.includes("primary")) {
          primaryGate.resolve();
          communityGate.resolve();
        }
        await communityGate.promise;
        return new Response("unavailable", { status: 503 });
      }
      started.push("primary");
      if (started.includes("community")) {
        primaryGate.resolve();
        communityGate.resolve();
      }
      await primaryGate.promise;
      return new Response("[]", { status: 200 });
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await runScheduledLookalikeMonitoring(env, {
        fetcher,
        minIntervalMs: 0,
        communityTimeoutMs: 5_000,
      });

      expect(started.sort()).toEqual(["community", "primary"]);
      expect(summary).toMatchObject({
        domainsExamined: 1,
        queriesExecuted: 1,
        unavailableQueries: 0,
        unavailableSupplements: 1,
        stoppedByBudget: false,
      });
    } finally {
      primaryGate.resolve();
      communityGate.resolve();
      logs.mockRestore();
    }
  });

  it("wraps immediately without an empty wasted day when domain count is an exact multiple of maxDomains", async () => {
    const domains = [
      "alpha.invalid",
      "bravo.invalid",
      "charlie.invalid",
      "delta.invalid",
      "echo.invalid",
      "foxtrot.invalid",
    ];
    const { env } = syntheticEnvironment(domains, { maxDomains: "6", queryBudget: "12" });
    const fetcher = vi.fn<typeof fetch>(async () => new Response("[]", { status: 200 }));
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const day1 = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(day1.domainsExamined).toBe(6);

      const day2 = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(day2.domainsExamined).toBe(6);
      expect(day2.queriesExecuted).toBe(12);
    } finally {
      logs.mockRestore();
    }
  });

  it.each([4, 1])("covers all active tenants with a shared budget of %i", async (budget) => {
    const kv = new Map<string, string>();
    const byTenant: Record<string, string[]> = {
      "tenant-a": ["alpha.invalid"],
      "tenant-b": ["beta.invalid"],
    };
    const database = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            bound = values;
            return statement;
          },
          async all() {
            if (sql.includes("DISTINCT tenant_id")) {
              return { results: Object.keys(byTenant).map((tenant_id) => ({ tenant_id })) };
            }
            if (sql.includes("FROM monitored_domain")) {
              const tenantId = String(bound[0]);
              const hasAfter = sql.includes("AND domain > ?");
              const after = hasAfter ? String(bound[1]) : null;
              const limit = Number(hasAfter ? bound[2] : bound[1]);
              const sorted = [...(byTenant[tenantId] ?? [])].sort();
              const filtered = after === null ? sorted : sorted.filter((d) => d > after);
              return { results: filtered.slice(0, limit).map((domain) => ({ domain })) };
            }
            return { results: [] };
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const cache = {
      async get(key: string, type?: string) {
        const value = kv.get(key);
        if (value === undefined) return null;
        return type === "json" ? JSON.parse(value) : value;
      },
      async put(key: string, value: string) {
        kv.set(key, value);
      },
      async delete(key: string) {
        kv.delete(key);
      },
    } as unknown as KVNamespace;
    const fetcher = vi.fn<typeof fetch>(async () => new Response("[]", { status: 200 }));
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const run = () =>
        runScheduledLookalikeMonitoring(
          {
            DB: database,
            CACHE: cache,
            REFERENCE_DATA: {} as unknown as R2Bucket,
            DEFAULT_TENANT_ID: "tenant-a",
            LOOKALIKE_ENABLED: "true",
            LOOKALIKE_MAX_DOMAINS: "6",
            LOOKALIKE_CT_QUERY_BUDGET: String(budget),
          },
          { fetcher, minIntervalMs: 0 },
        );

      const summary = await run();
      expect(summary.domainsExamined).toBe(Math.min(2, budget));
      if (budget === 1) expect((await run()).domainsExamined).toBe(1);
      expect(kv.has("lookalike:cursor:v1:tenant-a:alpha.invalid")).toBe(true);
      expect(kv.has("lookalike:cursor:v1:tenant-b:beta.invalid")).toBe(true);
    } finally {
      logs.mockRestore();
    }
  });

  it("continues monitoring when loading the public-suffix index from R2 throws", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("[]", { status: 200 }));
    const { env } = syntheticEnvironment(["alpha.invalid"], { queryBudget: "2" });
    env.REFERENCE_DATA = {
      get: vi.fn(async () => {
        throw new Error("R2 transient failure");
      }),
    } as unknown as R2Bucket;
    const suffixMod = await import("../../src/assessment/checks/dmarc/public-suffix");
    const spy = vi
      .spyOn(suffixMod, "loadPublicSuffixIndex")
      .mockRejectedValueOnce(new Error("R2 transient failure"));
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(summary.domainsExamined).toBe(1);
    } finally {
      spy.mockRestore();
      logs.mockRestore();
    }
  });

  it("advances past a candidate with an oversized response across scheduled runs", async () => {
    const { env, kv } = syntheticEnvironment(["alpha.invalid"], { queryBudget: "2" });
    const queriedDomains: string[] = [];
    let blockedCandidate: string | null = null;
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const domain = new URL(String(input)).searchParams.get("domain") ?? "";
      queriedDomains.push(domain);
      if (queriedDomains.length === 2 && blockedCandidate === null) {
        blockedCandidate = domain;
      }
      if (domain === blockedCandidate) {
        const payload = JSON.stringify([
          {
            id: "oversized-1",
            not_before: "2026-08-20T11:00:00Z",
            not_after: "2026-09-20T11:00:00Z",
            dns_names: Array.from(
              { length: 9_000 },
              (_, index) => `${String(index).padStart(60, "x")}.${"y".repeat(60)}.${domain}`,
            ),
          },
        ]);
        return new Response(payload, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        });
      }
      return new Response("[]", { status: 200 });
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const firstSummary = await runScheduledLookalikeMonitoring(env, {
        fetcher,
        minIntervalMs: 0,
      });
      const firstCursor = JSON.parse(
        kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}",
      ) as { nextStartAt?: number };
      expect(firstCursor.nextStartAt).toBe(2);
      expect(firstSummary.skippedCandidates).toEqual([
        { candidate: blockedCandidate, reason: "response-too-large" },
      ]);

      const secondSummary = await runScheduledLookalikeMonitoring(env, {
        fetcher,
        minIntervalMs: 0,
      });
      const secondCursor = JSON.parse(
        kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}",
      ) as { nextStartAt?: number };
      expect(secondCursor.nextStartAt).toBe(4);
      expect(secondSummary.skippedCandidates).toEqual([]);
      expect(queriedDomains.length).toBe(4);
      expect(new Set(queriedDomains).size).toBe(4);
    } finally {
      logs.mockRestore();
    }
  });

  it("retries transient provider failures briefly before advancing past a persistently failing candidate", async () => {
    const { env, kv } = syntheticEnvironment(["alpha.invalid"], { queryBudget: "2" });
    const queriedDomains: string[] = [];
    let failingCandidate: string | null = null;
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const domain = new URL(String(input)).searchParams.get("domain") ?? "";
      queriedDomains.push(domain);
      if (queriedDomains.length === 2 && failingCandidate === null) {
        failingCandidate = domain;
      }
      if (domain === failingCandidate) {
        return new Response("upstream error", { status: 503, headers: { "retry-after": "0" } });
      }
      return new Response("[]", { status: 200 });
    });
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // Run 1: candidate 0 succeeds, candidate 1 fails transiently -> cursor pauses at 1.
      const first = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(first.skippedCandidates).toEqual([]);
      expect(
        (
          JSON.parse(kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}") as {
            nextStartAt?: number;
          }
        ).nextStartAt,
      ).toBe(1);

      // Run 2: candidate 1 fails again -> cursor still pauses at 1 for retry.
      const second = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(second.skippedCandidates).toEqual([]);
      expect(
        (
          JSON.parse(kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}") as {
            nextStartAt?: number;
          }
        ).nextStartAt,
      ).toBe(1);

      // Run 3: consecutive stall threshold reached -> cursor advances past candidate 1.
      const third = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(third.skippedCandidates).toEqual([
        { candidate: failingCandidate, reason: "provider-error" },
      ]);
      expect(
        (
          JSON.parse(kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}") as {
            nextStartAt?: number;
          }
        ).nextStartAt,
      ).toBe(2);

      // Run 4: once past the failing candidate, remaining candidates progress normally.
      const fourth = await runScheduledLookalikeMonitoring(env, { fetcher, minIntervalMs: 0 });
      expect(fourth.skippedCandidates).toEqual([]);
      expect(
        (
          JSON.parse(kv.get("lookalike:cursor:v1:tenant-synthetic:alpha.invalid") ?? "{}") as {
            nextStartAt?: number;
          }
        ).nextStartAt,
      ).toBe(4);
    } finally {
      logs.mockRestore();
    }
  });
});
