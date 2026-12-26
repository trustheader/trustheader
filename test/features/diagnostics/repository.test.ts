import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1DiagnosticsRepository } from "../../../src/features/diagnostics";

const window = {
  previousFrom: "2026-06-21T00:00:00.000Z",
  from: "2026-07-21T00:00:00.000Z",
  to: "2026-08-20T00:00:00.000Z",
};

describe("D1 diagnostics repository", () => {
  it("serves projection totals from identical day-aligned windows", async () => {
    const queries: { sql: string; values: unknown[] }[] = [];
    const diagnostics = await createD1DiagnosticsRepository(database(queries)).load(
      "tenant-a",
      window,
    );

    expect(diagnostics.totals).toEqual({
      tenantAttributedReceivedPayloads: 12,
      payloadsWithAcceptedReportChildren: 9,
      payloadAcceptanceRate: 75,
      activeUnresolvedPayloads: { currentWindow: 3, previousWindow: 2 },
      acceptedReportChildren: 10,
      resolvedClassificationRecords: 4,
    });
    expect(diagnostics.lifecycleAnnotations).toEqual({
      deduplicatedPayloads: 1,
      deadLetteredPayloads: 1,
      externalDependencyFailurePayloads: 2,
    });
    expect(diagnostics.dualRead).toEqual({ served: "projection" });
    expect(queries.map(({ values }) => values)).toEqual([
      ["tenant-a", "2026-06-21", "2026-07-21", "2026-08-20"],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 101],
    ]);
    expect(queries[0]?.sql).toContain("FROM diagnostics_daily_counters");
    expect(queries[0]?.sql).toContain("COALESCE(SUM(tenant_attributed_received_payloads), 0)");
    expect(queries[0]?.sql).toContain("LIMIT 2");
  });

  it("serves projection totals when incumbent values differ", async () => {
    const diagnostics = await createD1DiagnosticsRepository(
      database([], incumbentCounters(), [
        {
          tenant_id: "tenant-a",
          window: "previous",
          ...previousCounters({ active_unresolved: 4 }),
        },
        { tenant_id: "tenant-a", window: "current", ...currentCounters({ active_unresolved: 4 }) },
      ]),
    ).load("tenant-a", window);

    expect(diagnostics.dualRead).toEqual({ served: "projection" });
  });

  it("rejects non-midnight windows and projection rows outside the authenticated tenant", async () => {
    const repository = createD1DiagnosticsRepository(database([], incumbentCounters()));
    await expect(
      repository.load("tenant-a", { ...window, from: "2026-07-21T12:00:00.000Z" }),
    ).rejects.toThrow("diagnostics from is invalid");

    await expect(
      createD1DiagnosticsRepository(
        database([], incumbentCounters(), [
          { tenant_id: "tenant-b", window: "current", ...currentCounters() },
        ]),
      ).load("tenant-a", window),
    ).rejects.toThrow("diagnostics daily counter projection row is invalid");
  });

  it("classifies active zero-report domains as unknown with domain-specific detail copy", async () => {
    const diagnostics = await createD1DiagnosticsRepository(
      databaseWithDomains([
        { tenant_id: "tenant-a", label: "observed.invalid", is_active: 1, parsed: 3 },
        { tenant_id: "tenant-a", label: "active-zero.invalid", is_active: 1, parsed: 0 },
        { tenant_id: "tenant-a", label: "paused.invalid", is_active: 0, parsed: 0 },
      ]),
    ).load("tenant-a", window);

    expect(diagnostics.throughput.byDomain).toEqual([
      expect.objectContaining({ label: "observed.invalid", state: "observed", parsed: 3 }),
      expect.objectContaining({ label: "active-zero.invalid", state: "unknown", parsed: 0 }),
      expect.objectContaining({ label: "paused.invalid", state: "expected-empty", parsed: 0 }),
    ]);
    for (const row of diagnostics.throughput.byDomain) {
      expect(row.detail).not.toMatch(/per reporter/iu);
    }
    expect(diagnostics.throughput.byDomain[1]?.detail).toContain("Needs triage");
  });
});

function databaseWithDomains(
  domainRows: readonly { tenant_id: string; label: string; is_active: number; parsed: number }[],
): TenantDatabase {
  const base = database([]);
  return {
    prepare(sql) {
      const statement = base.prepare(sql);
      if (!sql.includes("FROM monitored_domain")) return statement;
      return {
        bind(...values) {
          statement.bind(...values);
          return this;
        },
        first: () => statement.first(),
        run: () => statement.run(),
        all: () => Promise.resolve({ results: [...domainRows] }),
      };
    },
  };
}

function database(
  queries: { sql: string; values: unknown[] }[],
  totals = incumbentCounters(),
  projection = [
    { tenant_id: "tenant-a", window: "previous", ...previousCounters() },
    { tenant_id: "tenant-a", window: "current", ...currentCounters() },
  ],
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
            sql.includes("current_tenant_attributed_received_payloads")
              ? totals
              : {
                  campaign_operator: 1,
                  structurally_invalid_non_report: 1,
                  standards_shaped_parser_routing_gap: 0,
                  unavailable: 1,
                  standards_shaped_no_stored_child: 44,
                  accepted_child_lifecycle_history: 37,
                  explicit_hardening_rejections: 3,
                  attachment_free_or_non_report: 6,
                  opaque_retry_or_unavailable: 2,
                },
          ),
        run: () => Promise.resolve({}),
        all: () =>
          Promise.resolve({
            results: sql.includes("FROM diagnostics_daily_counters")
              ? projection
              : sql.includes("FROM ingest_receipt_event")
                ? [{ tenant_id: "tenant-a", label: "Example Receiver", received: 12, parsed: 9 }]
                : sql.includes("FROM monitored_domain")
                  ? [{ tenant_id: "tenant-a", label: "example.invalid", is_active: 0, parsed: 0 }]
                  : sql.includes("rule.rule_type = 'ingest-pipeline-health'")
                    ? [
                        {
                          tenant_id: "tenant-a",
                          id: 77,
                          event_type: "unknown-payload-volume-spike",
                          severity: "critical",
                          detail: "Unknown payload volume exceeded its configured threshold.",
                          created_at: "2026-08-18T00:00:00.000Z",
                          delivery_state: "delivered",
                        },
                      ]
                    : [],
          }),
      };
    },
  };
}

function emptyCounters() {
  return {
    tenant_attributed_received_payloads: 0,
    payloads_with_accepted_report_children: 0,
    accepted_report_children: 0,
    resolved_classification_records: 0,
    active_unresolved: 0,
    deduplicated_payloads: 0,
    dead_lettered_payloads: 0,
    external_dependency_failure_payloads: 0,
  };
}

function currentCounters(overrides = {}) {
  return {
    tenant_attributed_received_payloads: 12,
    payloads_with_accepted_report_children: 9,
    accepted_report_children: 10,
    resolved_classification_records: 4,
    active_unresolved: 3,
    deduplicated_payloads: 1,
    dead_lettered_payloads: 1,
    external_dependency_failure_payloads: 2,
    ...overrides,
  };
}

function previousCounters(overrides = {}) {
  return { ...emptyCounters(), active_unresolved: 2, ...overrides };
}

function incumbentCounters() {
  const current = currentCounters();
  const previous = previousCounters();
  return Object.fromEntries(
    Object.entries(current)
      .map(([column, value]) => [`current_${column}`, value])
      .concat(Object.entries(previous).map(([column, value]) => [`previous_${column}`, value])),
  );
}
