import { describe, expect, it, vi } from "vitest";
import type { TenantDatabase, TenantStatement } from "../../src/data/tenant";
import {
  createD1DependencyStateStore,
  createDependencyMonitor,
  type DependencyStateStore,
} from "../../src/dns/dependencies";
import type { DnsResponse, RecordType, Resolver } from "../../src/shared/resolver";

describe("external dependency monitor", () => {
  it("retries a transient SPF target once and stores the recovered state", async () => {
    let targetAttempts = 0;
    const resolver = resolverFor((name) => {
      if (name === "example.invalid") return txt("v=spf1 include:spf.example.invalid -all");
      if (name === "spf.example.invalid") {
        targetAttempts += 1;
        if (targetAttempts === 1) throw new Error("temporary DNS failure");
        return txt("v=spf1 -all");
      }
      return nxdomain();
    });
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const expected = [state({ status: "healthy" })];
    const monitor = createDependencyMonitor({
      resolver,
      states: {
        replace,
        list: async () => expected,
        listTransitionFailures: async () => [],
      },
      now: () => new Date("2026-08-24T12:00:00.000Z"),
      fetch: vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
    });

    await expect(monitor.check("tenant-a", "EXAMPLE.INVALID")).resolves.toBe(expected);
    expect(targetAttempts).toBe(2);
    expect(replace).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.arrayContaining([
        expect.objectContaining({
          dependency: "spf.example.invalid",
          status: "healthy",
          checkedAt: "2026-08-24T12:00:00.000Z",
        }),
      ]),
    );
  });

  it("does not retry a conclusive MTA-STS HTTP failure", async () => {
    const fetcher = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const monitor = createDependencyMonitor({
      resolver: mtaStsResolver(),
      states: {
        replace,
        list: async () => [],
        listTransitionFailures: async () => [],
      },
      fetch: fetcher,
    });

    await monitor.check("tenant-a", "example.invalid");

    expect(fetcher).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.arrayContaining([
        expect.objectContaining({
          kind: "mta-sts-policy",
          status: "hard-failure",
        }),
      ]),
    );
  });

  it.each(["192.168.1.1", null])(
    "records an unverified MTA-STS destination as transient (%s)",
    async (address) => {
      const fetcher = vi.fn(() =>
        Promise.resolve(new Response("version: STSv1\nmode: none\nmax_age: 86400\n")),
      );
      const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
      const monitor = createDependencyMonitor({
        resolver: mtaStsResolver(address),
        states: {
          replace,
          list: async () => [],
          listTransitionFailures: async () => [],
        },
        fetch: fetcher,
      });

      await monitor.check("tenant-a", "example.invalid");

      expect(replace).toHaveBeenCalledWith(
        "tenant-a",
        "example.invalid",
        expect.arrayContaining([
          expect.objectContaining({ kind: "mta-sts-policy", status: "transient-unreachable" }),
        ]),
      );
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("caps an SPF include fan-out at sixteen target lookups", async () => {
    const includes = Array.from({ length: 20 }, (_, index) => `include:spf-${index}.invalid`).join(
      " ",
    );
    const queriedTargets: string[] = [];
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const monitor = createDependencyMonitor({
      resolver: resolverFor((name) => {
        if (name === "example.invalid") return txt(`v=spf1 ${includes} -all`);
        if (name.startsWith("spf-")) {
          queriedTargets.push(name);
          return txt("v=spf1 -all");
        }
        return nxdomain();
      }),
      states: {
        replace,
        list: async () => [],
        listTransitionFailures: async () => [],
      },
    });

    await monitor.check("tenant-a", "example.invalid");

    expect(queriedTargets).toHaveLength(16);
    const persisted = replace.mock.calls[0]?.[2] ?? [];
    expect(persisted.filter((item) => item.kind === "spf-include")).toHaveLength(16);
  });

  it("bypasses the DNS cache via queryFresh on retry after a transient failure", async () => {
    let attempts = 0;
    const query = vi.fn<Resolver["query"]>(async (name) => {
      if (name === "example.invalid") return txt("v=spf1 include:spf.example.invalid -all");
      if (name === "spf.example.invalid") {
        attempts += 1;
        throw new Error("cached transient failure");
      }
      return nxdomain();
    });
    const queryFresh = vi.fn<Resolver["query"]>(async (name) => {
      if (name === "example.invalid") return txt("v=spf1 include:spf.example.invalid -all");
      if (name === "spf.example.invalid") {
        attempts += 1;
        return txt("v=spf1 -all");
      }
      return nxdomain();
    });
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const monitor = createDependencyMonitor({
      resolver: Object.assign({ query }, { queryFresh }),
      states: {
        replace,
        list: async () => [],
        listTransitionFailures: async () => [],
      },
    });

    await monitor.check("tenant-a", "example.invalid");

    expect(queryFresh).toHaveBeenCalled();
    expect(attempts).toBe(2);
    expect(replace).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.arrayContaining([
        expect.objectContaining({ dependency: "spf.example.invalid", status: "healthy" }),
      ]),
    );
  });

  it.each([
    "v=STSv1; id=ok; id=bad_id!",
    "v=STSv1;\nid=ok",
    "v=STSv1; id=ok; ext=é",
    "v=STSv1\n; id=ok",
  ])("does not fetch for invalid discovery %s", async (record) => {
    const fetcher = vi.fn<typeof fetch>();
    await createDependencyMonitor({
      resolver: mtaStsResolver(undefined, record),
      states: {
        replace: async () => {},
        list: async () => [],
        listTransitionFailures: async () => [],
      },
      fetch: fetcher,
    }).check("tenant-a", "example.invalid");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["<html>not a policy</html>", "text/plain", "hard-failure"],
    ["version: STSv1\nmode: none\nmax_age: 31557600", "text/plain", "healthy"],
    ["version: STSv1\nmode: none\nmax_age: 31557601", "text/plain", "hard-failure"],
    ["version: STSv1\nmode: none\nmax_age: 9999999999", "text/plain", "hard-failure"],
    [
      "version: STSv1\nmode: none\nmax_age: 300",
      "text/plain; charset=utf-8; charset=iso-8859-1",
      "hard-failure",
    ],
  ])("checks bounded MTA-STS response %s (%s) as %s", async (body, contentType, status) => {
    const fetcher = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": contentType } }),
      ),
    );
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const monitor = createDependencyMonitor({
      resolver: mtaStsResolver(),
      states: {
        replace,
        list: async () => [],
        listTransitionFailures: async () => [],
      },
      fetch: fetcher,
    });

    await monitor.check("tenant-a", "example.invalid");

    const options = fetcher.mock.calls[0]?.[1];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.redirect).toBe("manual");
    expect(new Headers(options?.headers).get("accept")).toBe("text/plain");
    expect(replace).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.arrayContaining([expect.objectContaining({ kind: "mta-sts-policy", status })]),
    );
  });

  it("preserves previously stored SPF dependency states when the root SPF lookup fails transiently", async () => {
    const existingSpf = state({
      kind: "spf-include",
      dependency: "spf.example.invalid",
      status: "healthy",
    });
    const replace = vi.fn<DependencyStateStore["replace"]>(() => Promise.resolve());
    const monitor = createDependencyMonitor({
      resolver: {
        query: async (name) => {
          if (name === "example.invalid") throw new Error("temporary root DNS outage");
          return nxdomain();
        },
      },
      states: {
        replace,
        list: async () => [existingSpf],
        listTransitionFailures: async () => [],
      },
    });

    await monitor.check("tenant-a", "example.invalid");

    expect(replace).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      expect.arrayContaining([
        expect.objectContaining({ kind: "spf-include", dependency: "spf.example.invalid" }),
      ]),
    );
  });
});

describe("D1 dependency state store", () => {
  it("upserts current observations and removes stale rows in one batch", async () => {
    const harness = databaseHarness();
    const store = createD1DependencyStateStore(harness.database);

    await store.replace("tenant-a", "example.invalid", [state({})]);

    expect(harness.batches).toHaveLength(1);
    const statements = harness.batches[0] ?? [];
    expect(statements).toHaveLength(2);
    expect(statements[0]?.query).toContain("INSERT INTO dependency_state");
    expect(statements[1]?.query).toContain("DELETE FROM dependency_state");
    expect(statements[1]?.values).toEqual([
      "tenant-a",
      "example.invalid",
      "spf-include",
      "spf.example.invalid",
    ]);
  });

  it("rejects a cross-domain observation before writing", async () => {
    const harness = databaseHarness();
    const store = createD1DependencyStateStore(harness.database);

    await expect(store.replace("tenant-a", "other.invalid", [state({})])).rejects.toThrow(
      "different policy domain",
    );
    expect(harness.batches).toHaveLength(0);
  });

  it("chunks stale-row deletion below 100 bind parameters when more than 45 states are stored", async () => {
    const harness = databaseHarness();
    const store = createD1DependencyStateStore(harness.database);
    const manyStates = Array.from({ length: 55 }, (_, index) =>
      state({ dependency: `dep-${String(index)}.example.invalid` }),
    );

    await store.replace("tenant-a", "example.invalid", manyStates);

    const allStatements = harness.batches.flat();
    expect(allStatements.length).toBeGreaterThan(0);
    for (const stmt of allStatements) {
      expect(stmt.values.length).toBeLessThan(100);
    }
  });
});

function state(overrides: Partial<ReturnType<typeof baseState>>) {
  return { ...baseState(), ...overrides };
}

function baseState() {
  return {
    policyDomain: "example.invalid",
    kind: "spf-include" as const,
    dependency: "spf.example.invalid",
    status: "healthy" as const,
    detail: "The referenced SPF record was resolved.",
    checkedAt: "2026-08-24T12:00:00.000Z",
    stateChangedAt: "2026-08-24T12:00:00.000Z",
    previousStatus: null,
  };
}

function resolverFor(load: (name: string, type: RecordType) => DnsResponse): Resolver {
  return { query: async (name, type) => load(name, type) };
}

function mtaStsResolver(
  address: string | null = "8.8.8.8",
  record = "v=STSv1 \t; \tid=policy1",
): Resolver {
  return resolverFor((name, type) => {
    if (name === "_mta-sts.example.invalid" && type === "TXT") {
      return txt(record);
    }
    if (name === "mta-sts.example.invalid") {
      if (type === "A") {
        if (address === null) throw new Error("temporary address lookup failure");
        return {
          transport: "json",
          resolver: "primary",
          message: { Status: 0, Answer: [{ name, type: 1, TTL: 300, data: address }] },
        };
      }
      if (type === "AAAA") {
        return { transport: "json", resolver: "primary", message: { Status: 0 } };
      }
    }
    return nxdomain();
  });
}

function txt(value: string): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: [{ name: "example.invalid", type: 16, TTL: 300, data: value }],
    },
  };
}

function nxdomain(): DnsResponse {
  return { transport: "json", resolver: "primary", message: { Status: 3 } };
}

interface RecordedStatement extends TenantStatement {
  readonly query: string;
  values: unknown[];
}

function databaseHarness() {
  const batches: RecordedStatement[][] = [];
  const database: TenantDatabase = {
    prepare(query) {
      const statement: RecordedStatement = {
        query,
        values: [],
        bind(...values) {
          statement.values = values;
          return statement;
        },
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => undefined,
      };
      return statement;
    },
    batch: async (statements) => {
      batches.push(statements as RecordedStatement[]);
      return [];
    },
  };
  return { batches, database };
}
