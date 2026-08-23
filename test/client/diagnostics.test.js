import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { DiagnosticsView, loadDiagnostics } from "../../src/client/diagnostics.jsx";

const diagnostics = {
  window: {
    days: 30,
    from: "2026-07-21T00:00:00.000Z",
    to: "2026-08-20T00:00:00.000Z",
  },
  totals: {
    tenantAttributedReceivedPayloads: 8,
    payloadsWithAcceptedReportChildren: 5,
    payloadAcceptanceRate: 62.5,
    activeUnresolvedPayloads: { currentWindow: 3, previousWindow: 4 },
    acceptedReportChildren: 7,
    resolvedClassificationRecords: 2,
  },
  activeUnresolvedByProvenance: {
    "campaign-operator": 1,
    "structurally-invalid-non-report": 1,
    "standards-shaped-parser-routing-gap": 0,
    unavailable: 1,
  },
  lifecycleAnnotations: {
    deduplicatedPayloads: 1,
    deadLetteredPayloads: 0,
    externalDependencyFailurePayloads: 1,
  },
  retainedPayloadClasses: {
    standardsShapedNoStoredChild: 44,
    acceptedChildLifecycleHistory: 37,
    explicitHardeningRejections: 3,
    attachmentFreeOrNonReport: 6,
    opaqueRetryOrUnavailable: 2,
  },
  alerts: [],
  throughput: {
    byReporter: [],
    byDomain: [
      {
        key: "domain-v1:fictional",
        label: "example.invalid",
        state: "expected-empty",
        received: null,
        parsed: 0,
        deduped: 0,
        failed: 0,
        unknown: 0,
        detail: "DNS verification is pending, so no reports are expected yet.",
      },
    ],
  },
  unavailable: {
    alerts: "Active alert state is unavailable.",
  },
};

describe("diagnostics client surface", () => {
  it("loads nullable pipeline counters from the diagnostics envelope", async () => {
    const request = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: "ok", data: { diagnostics } }),
    });

    await expect(loadDiagnostics(request)).resolves.toEqual(diagnostics);
  });

  it("rejects incomplete telemetry instead of filling it with sample values", async () => {
    const request = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: "ok",
        data: { diagnostics: { ...diagnostics, totals: { received: 4 } } },
      }),
    });

    await expect(loadDiagnostics(request)).rejects.toThrow("The diagnostics response was invalid.");
  });

  it("keeps measured zero, unknown and expected absence distinct", () => {
    const markup = renderToStaticMarkup(createElement(DiagnosticsView, { diagnostics }));

    expect(markup).toContain("Tenant-attributed received payloads (30d)");
    expect(markup).toContain("Payloads with accepted report children");
    expect(markup).toContain(">0<");
    expect(markup).toContain("Unavailable");
    expect(markup).toContain("Pipeline alert state is unavailable");
    expect(markup).toContain("example.invalid");
    expect(markup).toContain("Expected absence");
    expect(markup).toContain("no reports are expected yet");
    expect(markup).toContain("What the pipeline totals mean");
    expect(markup).toContain("counted once even when several lifecycle rows exist");
    expect(markup).toContain("Campaign or operator");
    expect(markup).toContain("Structurally invalid or non-report");
    expect(markup).toContain("Standards-shaped parser or routing gap");
    expect(markup).toContain("Standards-shaped, no stored child");
    expect(markup).toContain("Accepted-child lifecycle history");
    expect(markup).toContain("Explicit hardening rejection");
    expect(markup).toContain("Attachment-free or non-report");
    expect(markup).toContain("Opaque retry or unavailable");
    expect(markup).toContain("Origin and authentication provenance are unavailable");
    expect(markup).toContain("Distinct payload identities are deduplicated by digest");
    expect(markup).toContain("These annotations can overlap. They do not form a grand total.");
    expect(markup).toContain("What each throughput state means");
    expect(markup).toContain("never treated as a healthy result");
    expect(markup).toContain('data-point-of-use-explanation="pipeline-totals"');
    expect(markup).toContain('data-point-of-use-explanation="pipeline-throughput-states"');
    expect(markup).toContain('aria-labelledby="pipeline-throughput-heading"');
    expect(markup).not.toContain("98.6%");
  });

  it("keeps a measured zero active unresolved total visually neutral", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          totals: {
            ...diagnostics.totals,
            activeUnresolvedPayloads: { currentWindow: 0, previousWindow: 0 },
          },
        },
      }),
    );

    expect(markup).toMatch(
      /stat-card-neutral"><p class="stat-card-label">Active unresolved payloads<\/p>/u,
    );
  });

  it("does not fabricate an unresolved trend when either window is unavailable", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          totals: {
            ...diagnostics.totals,
            activeUnresolvedPayloads: { currentWindow: null, previousWindow: 4 },
          },
        },
      }),
    );

    expect(markup).toContain("Comparison with the previous receipt window is unavailable");
    expect(markup).not.toContain("Down from 4");
  });

  it("labels the severity column with severity rather than alert kind", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          alerts: [
            {
              id: "pipeline-alert-1",
              kind: "absence",
              severity: "critical",
              title: "No report activity",
              detail: "No reports were observed in the bounded window.",
              occurredAt: "2026-08-20T00:00:00.000Z",
            },
          ],
        },
      }),
    );

    expect(markup).toContain("status-pill-ember");
    expect(markup).toContain("<span>Critical</span>");
    expect(markup).not.toContain("<span>Absence</span>");
  });
});
