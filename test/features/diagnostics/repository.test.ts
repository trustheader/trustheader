import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1DiagnosticsRepository } from "../../../src/features/diagnostics";

const window = {
  previousFrom: "2026-06-21T00:00:00.000Z",
  from: "2026-07-21T00:00:00.000Z",
  to: "2026-08-20T00:00:00.000Z",
};

describe("D1 diagnostics repository", () => {
  it("dual-reads identical day-aligned windows and serves incumbent totals", async () => {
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
    expect(diagnostics.dualRead).toEqual({
      served: "incumbent",
      projected: { currentWindow: currentCounters(), previousWindow: previousCounters() },
      differences: { currentWindow: emptyCounters(), previousWindow: emptyCounters() },
    });
    expect(queries.map(({ values }) => values)).toEqual([
      ["tenant-a", window.previousFrom, window.from, window.to],
      ["tenant-a", "2026-06-21", "2026-07-21", "2026-08-20"],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 101],
    ]);
    expect(queries[0]?.sql).toContain("MIN(first_seen_at)");
    expect(queries[0]?.sql).toContain("INDEXED BY ingest_triage_by_tenant_kind");
    expect(queries[0]?.sql).toContain("resolved_at >= (SELECT previous_from_at FROM window)");
    expect(queries[0]?.sql).toContain("previous_deduplicated_payloads");
    expect(queries[1]?.sql).toContain("FROM diagnostics_daily_counters");
    expect(queries[1]?.sql).toContain("COALESCE(SUM(tenant_attributed_received_payloads), 0)");
    expect(queries[1]?.sql).toContain("LIMIT 2");
  });

  it("reports signed differences for every counter in both windows", async () => {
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

    expect(diagnostics.dualRead.served).toBe("incumbent");
    if (diagnostics.dualRead.served !== "incumbent") throw new Error("expected dual-read result");
    expect(diagnostics.dualRead.differences).toEqual({
      currentWindow: { ...emptyCounters(), active_unresolved: -1 },
      previousWindow: { ...emptyCounters(), active_unresolved: -2 },
    });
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
});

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
