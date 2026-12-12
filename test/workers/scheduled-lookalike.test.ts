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
});
