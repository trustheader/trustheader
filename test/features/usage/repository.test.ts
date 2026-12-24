import { describe, expect, it, vi } from "vitest";

import { createUsageRepository } from "../../../src/features/usage/repository";

describe("usage repository", () => {
  it("counts only owned raw keys and exact tenant rotation keys on shared bindings", async () => {
    const at = new Date("2026-08-20T00:00:00Z");
    const archive = {
      list: vi.fn(async () => ({
        objects: ["raw/a", "raw/b"].map((key) => ({ key, size: 42, uploaded: at })),
        truncated: false,
      })),
    };
    const cache = {
      list: vi.fn(async () => ({
        keys: [{ name: "portfolio-monitor:rotation:a" }, { name: "portfolio-monitor:rotation:ab" }],
        list_complete: true,
      })),
    };
    const database = databaseForUsage();
    const scoped = {
      prepare(sql: string) {
        if (!sql.includes("json_each")) return database.prepare(sql);
        return {
          bind(tenant: unknown, keys: unknown) {
            expect(tenant).toBe("a");
            expect(keys).toBe(JSON.stringify(["raw/a", "raw/b"]));
            return { all: async () => ({ results: [{ r2_key: "raw/a" }] }) };
          },
        };
      },
    };
    const usage = await createUsageRepository({
      archive,
      cache,
      database: scoped,
      sharedBindings: true,
    }).load("a", at);
    expect(archive.list).toHaveBeenCalledWith({ limit: 1000, prefix: "raw/" });
    expect(cache.list).toHaveBeenCalledWith({
      limit: 1000,
      prefix: "portfolio-monitor:rotation:a",
    });
    expect(usage.stores.find((row) => row.store === "r2")).toMatchObject({ count: 1, bytes: 42 });
    expect(usage.stores.find((row) => row.store === "kv")).toMatchObject({ count: 1 });
  });

  it("measures every R2 page, keeps KV bytes unavailable, and derives a retained-object trend", async () => {
    const archive = {
      list: vi
        .fn()
        .mockResolvedValueOnce({
          objects: [
            { key: "raw/a", size: 120, uploaded: new Date("2026-08-23T00:00:00.000Z") },
            { key: "raw/b", size: 80, uploaded: new Date("2026-07-20T00:00:00.000Z") },
          ],
          truncated: true,
          cursor: "next-page",
        })
        .mockResolvedValueOnce({
          objects: [{ key: "raw/c", size: 40, uploaded: new Date("2026-06-20T00:00:00.000Z") }],
          truncated: false,
          delimitedPrefixes: [],
        }),
    };
    const cache = {
      list: vi
        .fn()
        .mockResolvedValueOnce({ keys: [{ name: "first" }], list_complete: false, cursor: "next" })
        .mockResolvedValueOnce({
          keys: [{ name: "second" }],
          list_complete: true,
          cacheStatus: null,
        }),
    };
    const database = databaseForUsage();

    const usage = await createUsageRepository({ archive, cache, database }).load(
      "tenant-for-test",
      new Date("2026-08-24T00:00:00.000Z"),
    );

    expect(archive.list).toHaveBeenNthCalledWith(1, { limit: 1000 });
    expect(archive.list).toHaveBeenNthCalledWith(2, { limit: 1000, cursor: "next-page" });
    expect(cache.list).toHaveBeenNthCalledWith(1, { limit: 1000 });
    expect(cache.list).toHaveBeenNthCalledWith(2, { limit: 1000, cursor: "next" });
    expect(usage.stores).toEqual([
      expect.objectContaining({
        store: "r2",
        count: 3,
        bytes: 240,
        trend: expect.objectContaining({ recentBytes: 120, previousBytes: 80 }),
      }),
      expect.objectContaining({
        store: "d1",
        count: 7,
        bytes: 16_384,
        trend: expect.objectContaining({
          recentCount: 3,
          previousCount: 2,
          recentBytes: null,
          previousBytes: null,
        }),
      }),
      expect.objectContaining({
        store: "kv",
        count: 2,
        bytes: null,
        unavailable: "Workers KV list results do not include stored value sizes.",
      }),
    ]);
  });

  it("does not turn unsupported D1 allocation pragmas into a measurement", async () => {
    const database = {
      prepare(sql: string) {
        if (sql.includes("page_count")) throw new Error("pragma unavailable");
        if (sql.includes("recent_report_count")) {
          return statement([{ report_count: 0, recent_report_count: 0, previous_report_count: 0 }]);
        }
        return statement([]);
      },
    };

    const usage = await createUsageRepository({
      archive: { list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }) },
      cache: { list: async () => ({ keys: [], list_complete: true, cacheStatus: null }) },
      database,
    }).load("tenant-for-test", new Date("2026-08-24T00:00:00.000Z"));

    expect(usage.stores.find((store) => store.store === "d1")).toEqual(
      expect.objectContaining({
        count: 0,
        bytes: null,
        unavailable: "D1 allocation bytes are unavailable from this database binding.",
      }),
    );
  });

  it("ranks measured D1 report records by monitored domain without presenting raw input bytes as D1 bytes", async () => {
    const usage = await createUsageRepository({
      archive: { list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }) },
      cache: { list: async () => ({ keys: [], list_complete: true, cacheStatus: null }) },
      database: databaseForUsage([
        { policy_domain: "first.example.invalid", report_count: 5 },
        { policy_domain: "second.example.invalid", report_count: 2 },
      ]),
    }).load("tenant-for-test", new Date("2026-08-24T00:00:00.000Z"));

    expect(usage.largestConsumers).toEqual([
      { store: "d1", policyDomain: "first.example.invalid", count: 5, bytes: null },
      { store: "d1", policyDomain: "second.example.invalid", count: 2, bytes: null },
    ]);
  });

  it("labels the cost as approximate and states the measured-storage-only assumptions", async () => {
    const usage = await createUsageRepository({
      archive: { list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }) },
      cache: { list: async () => ({ keys: [], list_complete: true, cacheStatus: null }) },
      database: databaseForUsage(),
    }).load("tenant-for-test", new Date("2026-08-24T00:00:00.000Z"));

    expect(usage.approximateCost).toMatchObject({
      label: "Approximate monthly storage cost",
      assumptions: expect.arrayContaining([
        expect.stringContaining("R2 Standard storage"),
        expect.stringContaining("D1 paid-plan storage"),
        expect.stringContaining("Excludes request"),
      ]),
    });
  });

  it("prices dated R2 Standard storage across the 2027 PAYG transition boundaries", async () => {
    const loadAt = async (r2Bytes: number, measuredAtIso: string) =>
      createUsageRepository({
        archive: {
          list: async () => ({
            objects: [
              { key: "raw/archive.eml.gz", size: r2Bytes, uploaded: new Date(measuredAtIso) },
            ],
            truncated: false,
          }),
        },
        cache: { list: async () => ({ keys: [], list_complete: true }) },
        database: databaseForUsage(),
      }).load("tenant-for-test", new Date(measuredAtIso));

    const overAllowanceBytes = 110_000_000_000;
    const withinAllowanceBytes = 10_000_000_000;

    expect(
      (await loadAt(overAllowanceBytes, "2026-12-31T23:59:59.999Z")).approximateCost.amountUsd,
    ).toBe(1.5);
    expect(
      (await loadAt(overAllowanceBytes, "2027-01-01T00:00:00.000Z")).approximateCost.amountUsd,
    ).toBe(1.5);
    expect(
      (await loadAt(overAllowanceBytes, "2027-03-14T23:59:59.999Z")).approximateCost.amountUsd,
    ).toBe(1.5);
    expect(
      (await loadAt(overAllowanceBytes, "2027-03-15T00:00:00.000Z")).approximateCost.amountUsd,
    ).toBe(1.85);

    expect(
      (await loadAt(withinAllowanceBytes, "2026-12-31T23:59:59.999Z")).approximateCost.amountUsd,
    ).toBe(0);
    expect(
      (await loadAt(withinAllowanceBytes, "2027-03-15T00:00:00.000Z")).approximateCost.amountUsd,
    ).toBe(0);
  });

  it("states dated R2 Standard assumptions, contract rates, and account allowance across the 2027 PAYG transitions", async () => {
    const r2AssumptionAt = async (measuredAtIso: string) => {
      const usage = await createUsageRepository({
        archive: {
          list: async () => ({
            objects: [
              {
                key: "raw/archive.eml.gz",
                size: 110_000_000_000,
                uploaded: new Date(measuredAtIso),
              },
            ],
            truncated: false,
          }),
        },
        cache: { list: async () => ({ keys: [], list_complete: true }) },
        database: databaseForUsage(),
      }).load("tenant-for-test", new Date(measuredAtIso));
      const line = usage.approximateCost.assumptions.find((item) =>
        item.includes("R2 Standard storage"),
      );
      expect(line).toBeDefined();
      return line as string;
    };

    const beforeJan = await r2AssumptionAt("2026-12-31T23:59:59.999Z");
    expect(beforeJan).toContain("$0.015");
    expect(beforeJan).toContain("$0.0185");
    expect(beforeJan).toContain("2027-01-01");
    expect(beforeJan).toContain("2027-03-15");
    expect(beforeJan.toLowerCase()).toContain("contract");
    expect(beforeJan.toLowerCase()).toContain("account");
    expect(beforeJan).toContain("10 GB-month");

    const janToMidMarch = await r2AssumptionAt("2027-01-01T00:00:00.000Z");
    expect(janToMidMarch).toContain("$0.015");
    expect(janToMidMarch).toContain("$0.0185");
    expect(janToMidMarch).toContain("2027-01-01");
    expect(janToMidMarch).toContain("2027-03-15");
    expect(janToMidMarch.toLowerCase()).toContain("contract");
    expect(janToMidMarch.toLowerCase()).toContain("account");
    expect(janToMidMarch).toContain("10 GB-month");

    const fromMidMarch = await r2AssumptionAt("2027-03-15T00:00:00.000Z");
    expect(fromMidMarch).toContain("$0.0185");
    expect(fromMidMarch).not.toContain("$0.015");
    expect(fromMidMarch.toLowerCase()).toContain("contract");
    expect(fromMidMarch.toLowerCase()).toContain("account");
    expect(fromMidMarch).toContain("10 GB-month");
  });
});

function databaseForUsage(domainRows: readonly Record<string, unknown>[] = []) {
  return {
    prepare(sql: string) {
      if (sql.includes("page_count")) return statement([{ page_count: 4 }]);
      if (sql.includes("page_size")) return statement([{ page_size: 4096 }]);
      if (sql.includes("GROUP BY report.policy_domain")) return statement(domainRows);
      return statement([{ report_count: 7, recent_report_count: 3, previous_report_count: 2 }]);
    },
  };
}

function statement(rows: readonly Record<string, unknown>[]) {
  return {
    bind: () => ({
      all: async () => ({ results: rows }),
    }),
  };
}
