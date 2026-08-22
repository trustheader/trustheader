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
        received: null,
        parsed: 9,
        parsedRate: null,
        deduped: 1,
        failed: 1,
        previousFailed: 2,
        unknown: 1,
      },
      alerts: [],
      failureCategories: {
        malformed: 1,
        internal: 0,
        externalDependency: null,
      },
      throughput: {
        byReporter: [
          {
            key: "reporter:Example Receiver",
            label: "Example Receiver",
            state: "observed",
            received: null,
            parsed: 9,
            deduped: null,
            failed: null,
            unknown: null,
            detail:
              "Parsed report rows are measured; receipt totals, rejections and deduplications cannot be attributed to this row.",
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
        received:
          "Receipt-boundary events are not retained; report and triage rows have different cardinalities.",
        parsedRate:
          "A parse rate needs receipt-boundary events, which are not retained in the applied schema.",
        alerts:
          "Stored alert history records delivery, not whether an alert remains active or resolved.",
        externalDependency:
          "Stored triage outcomes do not classify dependency failures separately from dead-letter handling.",
        throughputFailures:
          "Rejected and deduplicated payloads do not retain reporter or policy-domain attribution.",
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
    expect(queries[4]?.sql).toContain("rule.rule_type = 'ingest-pipeline-health'");
  });

  it("keeps receipt totals and parse rate unavailable even when stored row counts are zero", async () => {
    const repository = createD1DiagnosticsRepository(
      database([], {
        parsed: 0,
        deduped: 0,
        unknown: 0,
        failed: 0,
        previous_failed: 0,
      }),
    );

    const diagnostics = await repository.load("tenant-a", window);

    expect(diagnostics.totals.received).toBeNull();
    expect(diagnostics.totals.parsedRate).toBeNull();
    expect(diagnostics.unavailable.parsedRate).toBe(
      "A parse rate needs receipt-boundary events, which are not retained in the applied schema.",
    );
  });
});

function database(
  queries: { sql: string; values: unknown[] }[],
  totals = { parsed: 9, deduped: 1, unknown: 1, failed: 1, previous_failed: 2 },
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
            sql.includes("AS previous_failed") ? totals : { malformed: 1, internal: 0 },
          ),
        run: () => Promise.resolve({}),
        all: () =>
          Promise.resolve({
            results: sql.includes("COALESCE(NULLIF(TRIM(reporter_org)")
              ? [{ tenant_id: "tenant-a", label: "Example Receiver", parsed: 9 }]
              : sql.includes("FROM monitored_domain")
                ? [{ tenant_id: "tenant-a", label: "example.invalid", is_active: 0, parsed: 0 }]
                : [],
          }),
      };
    },
  };
}
