import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1DiagnosticsRepository } from "../../../src/features/diagnostics";

const window = {
  previousFrom: "2026-06-20T12:00:00.000Z",
  from: "2026-07-20T12:00:00.000Z",
  to: "2026-08-19T12:00:00.000Z",
};

describe("D1 diagnostics repository", () => {
  it("loads tenant-scoped stored outcomes sequentially and keeps zero distinct from unavailable", async () => {
    const queries: { sql: string; values: unknown[] }[] = [];
    const repository = createD1DiagnosticsRepository(database(queries));

    await expect(repository.load("tenant-a", window)).resolves.toEqual({
      totals: {
        received: 12,
        parsed: 9,
        parsedRate: 75,
        deduped: 1,
        failed: 1,
        previousFailed: 2,
        unknown: 1,
      },
      alerts: [],
      failureCategories: {
        malformed: 1,
        internal: 0,
        externalDependency: 2,
      },
      throughput: {
        byReporter: [
          {
            key: "reporter:Example Receiver",
            label: "Example Receiver",
            state: "observed",
            received: 12,
            parsed: 9,
            deduped: null,
            failed: null,
            unknown: null,
            detail:
              "Received and parsed payloads are measured at the retained receipt boundary; other outcomes remain unavailable per reporter.",
          },
        ],
        byDomain: [
          {
            key: "domain:example.invalid",
            label: "example.invalid",
            state: "expected-empty",
            received: null,
            parsed: 0,
            deduped: null,
            failed: null,
            unknown: null,
            detail:
              "This monitored domain is inactive, so zero parsed reports are expected. Receipt totals are unavailable.",
          },
        ],
      },
      unavailable: {
        alerts:
          "Stored alert history records delivery, not whether an alert remains active or resolved.",
        preTenantDependencyFailures:
          "Dependency failures before recipient resolution cannot be attributed to a tenant and are excluded.",
        throughputFailures:
          "Per-domain receipt attribution and per-reporter malformed or deduplicated outcomes are not retained.",
      },
    });

    expect(queries).toHaveLength(5);
    expect(queries.map((query) => query.values)).toEqual([
      ["tenant-a", window.from, window.to, window.previousFrom],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to],
    ]);
    expect(queries[0]?.sql).toContain("tenant_id = (SELECT tenant_id FROM window)");
    expect(queries[1]?.sql).toContain("kind = 'malformed'");
    expect(queries[1]?.sql).toContain("'rollup-failed'");
    expect(queries[1]?.sql).toContain("external_dependency_failed_at IS NOT NULL");
    expect(queries[4]?.sql).toContain("rule.rule_type = 'ingest-pipeline-health'");
  });

  it("keeps measured zero receipt totals distinct from unavailable figures", async () => {
    const repository = createD1DiagnosticsRepository(
      database([], {
        received: 0,
        parsed: 0,
        deduped: 0,
        unknown: 0,
        failed: 0,
        previous_failed: 0,
      }),
    );

    const diagnostics = await repository.load("tenant-a", window);

    expect(diagnostics.totals.received).toBe(0);
    expect(diagnostics.totals.parsedRate).toBe(0);
    expect(diagnostics.unavailable.parsedRate).toBeUndefined();
  });
});

function database(
  queries: { sql: string; values: unknown[] }[],
  totals = { received: 12, parsed: 9, deduped: 1, unknown: 1, failed: 1, previous_failed: 2 },
): TenantDatabase {
  return {
    prepare(sql) {
      const query = { sql, values: [] as unknown[] };
      queries.push(query);
      return {
        bind(...values) {
          query.values = values;
          return this;
        },
        first: () =>
          Promise.resolve(
            sql.includes("AS previous_failed")
              ? totals
              : { malformed: 1, internal: 0, external_dependency: 2 },
          ),
        run: () => Promise.resolve({}),
        all: () =>
          Promise.resolve({
            results: sql.includes("FROM ingest_receipt_event")
              ? [{ tenant_id: "tenant-a", label: "Example Receiver", received: 12, parsed: 9 }]
              : sql.includes("FROM monitored_domain")
                ? [{ tenant_id: "tenant-a", label: "example.invalid", is_active: 0, parsed: 0 }]
                : [],
          }),
      };
    },
  };
}
