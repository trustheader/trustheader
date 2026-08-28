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
        tenantAttributedReceivedPayloads: 12,
        payloadsWithAcceptedReportChildren: 9,
        payloadAcceptanceRate: 75,
        activeUnresolvedPayloads: { currentWindow: 3, previousWindow: 2 },
        acceptedReportChildren: 10,
        resolvedClassificationRecords: 4,
      },
      activeUnresolvedByProvenance: {
        "campaign-operator": 1,
        "structurally-invalid-non-report": 1,
        "standards-shaped-parser-routing-gap": 0,
        unavailable: 1,
      },
      lifecycleAnnotations: {
        deduplicatedPayloads: 1,
        deadLetteredPayloads: 1,
        externalDependencyFailurePayloads: 2,
      },
      retainedPayloadClasses: {
        standardsShapedNoStoredChild: 44,
        acceptedChildLifecycleHistory: 37,
        explicitHardeningRejections: 3,
        attachmentFreeOrNonReport: 6,
        opaqueRetryOrUnavailable: 2,
      },
      pipelineAlertHistory: [
        {
          eventId: 77,
          eventType: "unknown-payload-volume-spike",
          severity: "critical",
          detail: "Unknown payload volume exceeded its configured threshold.",
          createdAt: "2026-08-18T12:00:00.000Z",
          deliveryState: "delivered",
        },
      ],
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
        preTenantDependencyFailures:
          "Dependency failures before recipient resolution cannot be attributed to a tenant and are excluded.",
        throughputFailures:
          "Per-domain receipt attribution and per-reporter lifecycle annotations are not retained.",
      },
    });

    expect(queries).toHaveLength(6);
    expect(queries.map((query) => query.values)).toEqual([
      ["tenant-a", window.from, window.to, window.previousFrom],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 501],
      ["tenant-a", window.from, window.to, 101],
    ]);
    expect(queries[0]?.sql).toContain("tenant_id = (SELECT tenant_id FROM window)");
    expect(queries[0]?.sql).toContain("COUNT(*) FROM ingest_receipt_event");
    expect(queries[0]?.sql).toContain("COUNT(DISTINCT receipt.r2_key)");
    expect(queries[0]?.sql).toContain("triage.resolved_at IS NULL");
    expect(queries[0]?.sql).not.toContain("pre_resolution_ingest_archive");
    expect(queries[1]?.sql).toContain("diagnostics_provenance_category");
    expect(queries[1]?.sql).not.toContain("pre_resolution_ingest_archive");
    expect(queries[2]?.sql).toContain("GROUP BY triage.sha256");
    expect(queries[2]?.sql).toContain("reconciliation_target_type = 'tlsrpt'");
    expect(queries[2]?.sql).not.toContain("raw/unknown/*.json");
    expect(queries[5]?.sql).toContain("rule.rule_type = 'ingest-pipeline-health'");
    expect(queries[5]?.sql).toContain("event.delivery_state = 'digested'");
  });

  it("keeps measured zero receipt totals distinct from unavailable figures", async () => {
    const repository = createD1DiagnosticsRepository(
      database([], {
        tenant_attributed_received_payloads: 0,
        payloads_with_accepted_report_children: 0,
        accepted_report_children: 0,
        resolved_classification_records: 0,
        active_unresolved_current: 0,
        active_unresolved_previous: 0,
        deduplicated_payloads: 0,
        dead_lettered_payloads: 0,
        external_dependency_failure_payloads: 0,
      }),
    );

    const diagnostics = await repository.load("tenant-a", window);

    expect(diagnostics.totals.tenantAttributedReceivedPayloads).toBe(0);
    expect(diagnostics.totals.payloadAcceptanceRate).toBe(0);
  });
});

function database(
  queries: { sql: string; values: unknown[] }[],
  totals = {
    tenant_attributed_received_payloads: 12,
    payloads_with_accepted_report_children: 9,
    accepted_report_children: 10,
    resolved_classification_records: 4,
    active_unresolved_current: 3,
    active_unresolved_previous: 2,
    deduplicated_payloads: 1,
    dead_lettered_payloads: 1,
    external_dependency_failure_payloads: 2,
  },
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
            sql.includes("tenant_attributed_received_payloads")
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
            results: sql.includes("FROM ingest_receipt_event")
              ? [
                  {
                    tenant_id: "tenant-a",
                    label: "Example Receiver",
                    received: 12,
                    parsed: 9,
                  },
                ]
              : sql.includes("FROM monitored_domain")
                ? [
                    {
                      tenant_id: "tenant-a",
                      label: "example.invalid",
                      is_active: 0,
                      parsed: 0,
                    },
                  ]
                : sql.includes("rule.rule_type = 'ingest-pipeline-health'")
                  ? [
                      {
                        tenant_id: "tenant-a",
                        id: 77,
                        event_type: "unknown-payload-volume-spike",
                        severity: "critical",
                        detail: "Unknown payload volume exceeded its configured threshold.",
                        created_at: "2026-08-18T12:00:00.000Z",
                        delivery_state: "delivered",
                      },
                    ]
                  : [],
          }),
      };
    },
  };
}
