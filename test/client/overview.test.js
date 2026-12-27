import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  collapseConsecutiveAssessmentActivity,
  loadOverview,
  OverviewGuidance,
} from "../../src/client/overview.jsx";
import Overview from "../../src/features/overview/overview.jsx";

const overview = {
  monitoredDomains: 2,
  messageVolume: 1200,
  alignedPassRate: 98.4,
  sendingSources: 12,
  authenticityOrigins: {
    authenticallyIncluded: {
      messageVolume: 1100,
      alignedPassRate: 98.6,
      sendingSources: 11,
    },
    operatorIncluded: {
      messageVolume: 100,
      alignedPassRate: 96,
      sendingSources: 1,
    },
    unassessed: {
      messageVolume: 0,
      alignedPassRate: null,
      sendingSources: 0,
    },
  },
  attention: [
    {
      policyDomain: "example.com",
      state: "could-not-check",
      status: "unverifiable",
      stale: false,
      observedAt: "2026-08-19T12:00:00.000Z",
      actionNeededCount: 0,
      uncheckedCount: 1,
      recordsToReview: [
        { kind: "dmarc-policy", name: "_dmarc.example.com", status: "unverifiable" },
      ],
      href: "/domains/example.com",
    },
  ],
  recentActivity: [
    {
      id: "alert-1",
      kind: "alert",
      title: "New sender detected",
      detail: "example.com",
      occurredAt: "2026-08-19T12:00:00.000Z",
      href: "/alerts",
      tone: "info",
    },
  ],
};

describe("overview client", () => {
  it("warns about enabled rules without channels, including before domain setup", () => {
    for (const monitoredDomains of [0, 2]) {
      const render = (undeliverableAlertRules) =>
        renderToStaticMarkup(
          createElement(Overview, {
            overview: {
              ...overview,
              monitoredDomains,
              undeliverableAlertRules,
            },
          }),
        );
      expect(render(2)).toContain("2 enabled alert rules have no delivery channel");
      expect(render(2)).toContain('href="/alerts"');
      expect(render(0)).not.toContain("enabled alert rules have no delivery channel");
    }
  });
  it("explains how overview totals and attention states affect the operator's domain", () => {
    const html = renderToStaticMarkup(createElement(OverviewGuidance));

    expect(html).toContain("How to read this overview");
    expect(html).toContain("aligned pass rate counts messages");
    expect(html).toContain("could not be checked is not treated as passing or failing");
    expect(html).toContain("stored assessment grade does not independently qualify");
    expect(html).toContain("<summary");
    expect(html).toContain('aria-controls="overview-guidance-content"');
    expect(html).toContain('id="overview-guidance-content"');
    expect(html).toContain('aria-live="polite"');
  });

  it("collapses consecutive identical assessment activity while retaining the newest link", () => {
    const repeated = [
      {
        id: "assessment-3",
        kind: "assessment",
        title: "Assessment completed",
        detail: "example.invalid · 75/100 · Grade C",
        occurredAt: "2026-08-19T12:03:00.000Z",
        href: "/assessments?policyDomain=example.invalid&runId=3",
        tone: "neutral",
      },
      {
        id: "assessment-2",
        kind: "assessment",
        title: "Assessment completed",
        detail: "example.invalid · 75/100 · Grade C",
        occurredAt: "2026-08-19T12:02:00.000Z",
        href: "/assessments?policyDomain=example.invalid&runId=2",
        tone: "neutral",
      },
      overview.recentActivity[0],
    ];

    expect(collapseConsecutiveAssessmentActivity(repeated)).toEqual([
      expect.objectContaining({
        id: "assessment-3",
        href: "/assessments?policyDomain=example.invalid&runId=3",
        detail: "example.invalid · 75/100 · Grade C · repeated 2 times",
      }),
      overview.recentActivity[0],
    ]);
  });

  it("loads the authenticated overview envelope", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data: { overview },
        }),
      ),
    );

    await expect(loadOverview(request)).resolves.toEqual(overview);
    expect(request).toHaveBeenCalledWith("/api/v1/overview", {
      headers: { accept: "application/json" },
    });
  });

  it("rejects a response whose nested alignment shape is incomplete", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        globalThis.Response.json({
          apiVersion: "v1",
          status: "ok",
          data: {
            overview: {
              ...overview,
              attention: [{ ...overview.attention[0], stale: "no" }],
            },
          },
        }),
      ),
    );

    await expect(loadOverview(request)).rejects.toThrow("The request failed with 200.");
  });

  it("renders stats, distinct attention state, activity and their links", () => {
    const html = renderToStaticMarkup(createElement(Overview, { overview }));

    expect(html).toContain("Messages observed (30d)");
    expect(html).toContain("1,200");
    expect(html).toContain("Authentically included");
    expect(html).toContain("Operator included");
    expect(html).toContain("Unassessed");
    expect(html).toContain("1,100");
    expect(html).toContain("100");
    expect(html).toContain("Could not check");
    expect(html).toContain('href="/domains/example.com"');
    expect(html).toContain("_dmarc.example.com");
    expect(html).toContain("Retry the DNS check before changing this record.");
    expect(html).toContain('href="/alerts"');
    expect(html).toContain('data-presentation="timestamp"');
    expect(html).toContain("19 Aug 2026, 12:00 UTC");
  });

  it("renders the populated TrustHeader overview and dated alignment values without filling gaps", () => {
    const alignmentTrend = Array.from({ length: 30 }, (_, index) => ({
      day: new Date(Date.UTC(2026, 7, index + 1)).toISOString().slice(0, 10),
      evaluatedMessages: index === 1 || index === 3 ? 10 : 0,
      alignedPassRate: index === 1 ? 0 : index === 3 ? 90 : null,
    }));
    const html = renderToStaticMarkup(
      createElement(Overview, { overview: { ...overview, alignmentTrend } }),
    );

    expect(html).toContain('data-v2-dashboard="overview"');
    expect(html).toContain('data-v2-stat-strip="overview-primary"');
    expect(html).toContain('data-v2-stat-strip="overview-inclusion"');
    expect(html).toContain('data-v2-status-word="could-not-check"');
    expect(html).toContain('aria-label="Overview statistics"');
    expect(html).toContain('aria-label="Overview activity"');
    expect(html).toContain("lg:grid-cols-2");
    expect(html).toContain("Domains needing attention");
    expect(html).toContain("Recent activity");
    expect(html).toContain("Aligned pass rate, all domains");
    expect(html).toContain('data-overview-alignment-trend="daily"');
    expect(html).toContain('data-overview-alignment-day="2026-08-02"');
    expect(html).toContain('data-overview-alignment-day="2026-08-04"');
    expect(html).not.toContain('data-overview-alignment-day="2026-08-03"');
    expect(html).toContain('aria-label="Daily alignment data"');
    expect(html).toContain("No data");
    expect(html).not.toContain("Historical daily points are not included in the overview response");
    expect(html).not.toContain("92%");
    expect(html).not.toContain("97.8%");
  });

  it("renders an unknown attention state neutrally instead of throwing", () => {
    const html = renderToStaticMarkup(
      createElement(Overview, {
        overview: {
          ...overview,
          attention: [
            {
              ...overview.attention[0],
              state: "future-state",
            },
          ],
        },
      }),
    );

    expect(html).toContain("Unknown state");
    expect(html).toContain('data-v2-status-word="future-state"');
    expect(html).toContain('data-status="info"');
    expect(html).toContain("</svg>Unknown state</span>");
    expect(html).toContain('href="/domains/example.com"');
  });

  it("renders the first-run route instead of an empty stat grid", () => {
    const html = renderToStaticMarkup(
      createElement(Overview, {
        overview: {
          ...overview,
          monitoredDomains: 0,
          attention: [],
          recentActivity: [],
        },
      }),
    );

    expect(html).toContain("Start by adding a monitored domain");
    expect(html).toContain('data-v2-journey-rail="first-run"');
    expect(html).toContain("Add domain");
    expect(html).toContain("Publish records");
    expect(html).toContain("Wait for reports");
    expect(html).toContain("Set up reporting");
    expect(html).toContain("No reports yet");
    expect(html).toContain('href="/domains/new"');
    expect(html).not.toContain("Domains monitored");
    expect(html.match(/<ol\b/g)).toHaveLength(1);
    expect(html.match(/<li\b/g)).toHaveLength(3);
    expect(html.match(/Wait for reports/g)).toHaveLength(1);
    expect(html.indexOf('href="/domains/new"')).toBeLessThan(html.indexOf("No reports yet"));
    expect(html.indexOf("Add a monitored domain")).toBeLessThan(html.indexOf("No reports yet"));
  });
});
