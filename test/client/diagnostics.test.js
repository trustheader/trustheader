import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { DiagnosticsView, loadDiagnostics } from "../../src/client/diagnostics.jsx";
import { expectPublishedDocsLink } from "../support/published-docs-link.js";

const diagnostics = {
  authorizationBootstrapOpen: true,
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
  unavailable: {},
};

const reviewCategories = [
  [
    "Standards-shaped parser or routing gap",
    "activeUnresolvedByProvenance",
    "standards-shaped-parser-routing-gap",
  ],
  ["Unavailable", "activeUnresolvedByProvenance", "unavailable"],
  [
    "Looked like a report, but none was stored",
    "retainedPayloadClasses",
    "standardsShapedNoStoredChild",
  ],
  ["Explicit hardening rejection", "retainedPayloadClasses", "explicitHardeningRejections"],
  ["Opaque retry or unavailable", "retainedPayloadClasses", "opaqueRetryOrUnavailable"],
  ["Dead-lettered payloads", "lifecycleAnnotations", "deadLetteredPayloads"],
  [
    "External dependency failure payloads",
    "lifecycleAnnotations",
    "externalDependencyFailurePayloads",
  ],
];

describe("diagnostics client surface", () => {
  it("links to the published docs for diagnosing missing reports", () => {
    const markup = renderToStaticMarkup(createElement(DiagnosticsView, { diagnostics }));
    expectPublishedDocsLink(markup, "runbooks/ingest-not-producing-reports.md");
  });

  it("announces console replay after inspection and disables replay when the archive is gone", async () => {
    const result = await build({
      stdin: {
        contents: `
      import {createRoot} from 'react-dom/client';
      import Page from './src/client/diagnostics.jsx';
      import {StatusAnnouncerProvider} from './src/client/status-announcer.jsx';
      createRoot(document.getElementById('root')).render(<StatusAnnouncerProvider><Page/></StatusAnnouncerProvider>);
    `,
        resolveDir: process.cwd(),
        loader: "jsx",
      },
      bundle: true,
      write: false,
      format: "iife",
      jsx: "automatic",
      loader: { ".css": "empty" },
    });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const posts = [];
      const rows = [1, 2].map((id) => ({
        id,
        failedAt: "2026-08-24T00:00:00.000Z",
        errorCode: "retry-exhausted",
        attempts: 5,
        retained: id === 2,
        canReplay: id === 2,
        status: "pending",
      }));
      await page.route("http://fixture.invalid/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        const ok = (data) => route.fulfill({ json: { status: "ok", data } });
        if (path === "/")
          return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
        if (route.request().method() === "POST") {
          posts.push(path);
          return ok({ queued: true });
        }
        if (path.endsWith("/diagnostics")) return ok({ diagnostics });
        if (path.endsWith("/dead-letters")) return ok({ deadLetters: rows, next: null });
        return ok({ deadLetter: rows.find((row) => path.endsWith(`/${row.id}`)) });
      });
      await page.goto("http://fixture.invalid/");
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const button = (name) => page.getByRole("button", { name });
      await button(/Review unresolved dead letters/).click();
      await button("Inspect 1").click();
      expect(await button("Replay this item").isDisabled()).toBe(true);
      await button("Back to list").click();
      await button("Inspect 2").click();
      expect(posts).toEqual([]);
      const live = page.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await browserExpect(live).toBeEmpty();
      await button("Replay this item").click();
      await browserExpect(live).toHaveText(
        "Replay queued. Refresh to check whether processing succeeded.",
      );
      await browserExpect(
        page.getByRole("status").filter({ hasText: "Replay queued" }),
      ).toHaveCount(1);
      expect(posts).toEqual(["/api/v1/diagnostics/dead-letters/2/replay"]);
    } finally {
      await browser.close();
    }
  }, 30000);
  it("distinguishes received items, individual reports and items that only looked like reports", () => {
    const markup = renderToStaticMarkup(createElement(DiagnosticsView, { diagnostics }));
    expect(markup).not.toMatch(/accepted report children|standards-shaped, no stored child/iu);
    expect(markup).toMatch(/Received items with at least one stored report[\s\S]{0,200}?>5</u);
    expect(markup).toMatch(/Individual reports stored[\s\S]{0,200}?>7</u);
    expect(markup).toMatch(/Looked like a report, but none was stored[\s\S]{0,200}?>44</u);
  });

  it.each(reviewCategories)(
    "renders %s with zero neutral, positive review and unknown distinct",
    (title, group, key) => {
      for (const value of [0, 2, null]) {
        const markup = renderToStaticMarkup(
          createElement(DiagnosticsView, {
            diagnostics: {
              ...diagnostics,
              [group]: { ...diagnostics[group], [key]: value },
            },
          }),
        );
        const category = markup
          .match(/<section\b[^>]*>\s*<h3\b[^>]*>[^<]*<\/h3>[\s\S]*?<\/section>/gu)
          ?.find((section) => section.includes(`>${title}</h3>`));
        expect(category).toBeDefined();
        expect(category).toContain(value === null ? ">Unknown<" : `>${value}<`);
        if (value === 0) {
          expect(category).not.toContain('data-status="warn"');
          expect(category).not.toContain("Needs review");
        } else {
          expect(category).toContain('data-status="warn"');
          expect(category).toContain("Needs review");
        }
      }
    },
  );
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

    expect(markup).toContain("Received items matched to monitored domains (30d)");
    expect(markup).toContain("Authorization bootstrap warning");
    expect(markup).toContain("Received items with at least one stored report");
    expect(markup).toContain(">0<");
    expect(markup).toContain("Unavailable");
    expect(markup).toContain("Recent pipeline alert deliveries");
    expect(markup).toContain("Unknown Payload Volume Spike");
    expect(markup).toContain("Delivered");
    expect(markup).toContain("This is delivery history, not an active or resolved alert state.");
    expect(markup).not.toContain("No pipeline alerts are active");
    expect(markup).toContain("example.invalid");
    expect(markup).toContain("Expected absence");
    expect(markup).toContain("no reports are expected yet");
    expect(markup).toContain("What the pipeline totals mean");
    expect(markup).toContain("counted once, even if it has several records");
    expect(markup).toContain("Campaign or operator");
    expect(markup).toContain("Structurally invalid or non-report");
    expect(markup).toContain("Standards-shaped parser or routing gap");
    expect(markup).toContain("Looked like a report, but none was stored");
    expect(markup).toContain("Past processing records for stored reports");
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
    expect(markup).toContain('data-v2-list="diagnostics"');
    expect(markup).toContain(
      'aria-label="Scrollable recent ingest-pipeline alert deliveries table"',
    );
    expect(markup).toContain('role="region"');
    expect(markup).not.toContain("stat-card");
    expect(markup).not.toContain("98.6%");
  });

  it("keeps a measured zero active unresolved total as a measured count", () => {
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

    expect(markup).toMatch(/Active unresolved payloads[\s\S]{0,200}?>0</u);
    expect(markup).not.toContain("stat-card-neutral");
  });

  it("does not fabricate an unresolved trend when either window is unavailable", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          totals: {
            ...diagnostics.totals,
            activeUnresolvedPayloads: {
              currentWindow: null,
              previousWindow: 4,
            },
          },
        },
      }),
    );

    expect(markup).toContain("Comparison with the previous receipt window is unavailable");
    expect(markup).not.toContain("Down from 4");
  });

  it("renders the stored severity in recent delivery history", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          pipelineAlertHistory: [
            {
              eventId: 78,
              eventType: "pipeline-quiet",
              severity: "critical",
              detail: "No reports were observed in the bounded window.",
              createdAt: "2026-08-20T00:00:00.000Z",
              deliveryState: "delivered",
            },
          ],
        },
      }),
    );

    expect(markup).toContain('data-v2-status-word="diagnostics"');
    expect(markup).toContain('data-status="fail"');
    expect(markup).toContain("Critical");
    expect(markup).toContain("Pipeline Quiet");
  });

  it("renders active zero-report domains as unknown and points operators to Reports Needs triage", () => {
    const markup = renderToStaticMarkup(
      createElement(DiagnosticsView, {
        diagnostics: {
          ...diagnostics,
          throughput: {
            byReporter: [],
            byDomain: [
              {
                key: "domain:active-zero.invalid",
                label: "active-zero.invalid",
                state: "unknown",
                received: null,
                parsed: 0,
                deduped: null,
                failed: null,
                unknown: null,
                detail:
                  "No parsed reports were stored for this active domain in this window. Receipt and triage totals are unavailable per domain; check Reports → Needs triage for domain-attributed triage rows.",
              },
            ],
          },
        },
      }),
    );

    const domainPanelMatch = markup.match(/id="domain-panel"[\s\S]*$/u)?.[0] ?? "";
    expect(domainPanelMatch).toContain("active-zero.invalid");
    expect(domainPanelMatch).toContain("Unknown");
    expect(domainPanelMatch).not.toContain("Observed");
    expect(domainPanelMatch).toContain("parsed reports only");
    expect(domainPanelMatch).toContain('href="/reports"');
  });
});
