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
    received: null,
    parsed: 0,
    parsedRate: null,
    deduped: 0,
    failed: null,
    previousFailed: null,
    unknown: 0,
  },
  alerts: [],
  failureCategories: {
    malformed: 0,
    internal: null,
    externalDependency: 0,
  },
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
    received:
      "Receipt-boundary events are not retained; report and triage rows have different cardinalities.",
    parsedRate:
      "A parse rate needs receipt-boundary events, which are not retained in the applied schema.",
    externalDependency:
      "Stored triage outcomes do not classify dependency failures separately from dead-letter handling.",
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

    expect(markup).toContain("Reports received (30d)");
    expect(markup).toContain("Parsed reports");
    expect(markup).toContain(">0<");
    expect(markup).toContain("Unknown");
    expect(markup).toContain("Receipt-boundary events are not retained");
    expect(markup).toContain("No pipeline alerts are active");
    expect(markup).toContain("example.invalid");
    expect(markup).toContain("Expected absence");
    expect(markup).toContain("no reports are expected yet");
    expect(markup).toContain("do not classify dependency failures separately");
    expect(markup).toContain("What the pipeline totals mean");
    expect(markup).toContain("repeated evidence already counted");
    expect(markup).toContain("What each throughput state means");
    expect(markup).toContain("never treated as a healthy result");
    expect(markup).toContain('data-point-of-use-explanation="pipeline-totals"');
    expect(markup).toContain('data-point-of-use-explanation="pipeline-throughput-states"');
    expect(markup).toContain('aria-labelledby="pipeline-throughput-heading"');
    expect(markup).not.toContain("98.6%");
  });

  it("keeps a measured zero failure total visually neutral", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          totals: {
            ...diagnostics.totals,
            failed: 0,
            previousFailed: 0,
          },
        },
      }),
    );

    expect(markup).toMatch(/stat-card-neutral"><p class="stat-card-label">Failed<\/p>/u);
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
