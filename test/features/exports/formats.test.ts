import { describe, expect, it } from "vitest";

import {
  periodicSummaryData,
  renderPeriodicSummaryText,
  renderStakeholderSummary,
  renderTechnicalReport,
} from "../../../src/features/exports/formats";
import type { ExportSnapshot } from "../../../src/features/exports/types";

const snapshot: ExportSnapshot = {
  scope: { kind: "policy-domain", policyDomain: "example.invalid" },
  period: {
    key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
    start: "2026-08-01T00:00:00.000Z",
    end: "2026-08-02T00:00:00.000Z",
  },
  generatedAt: "2026-08-02T00:01:00.000Z",
  totals: {
    messageCount: 1200,
    alignedMessageCount: 1080,
    failedMessageCount: 120,
    reportCount: 4,
    domainsTotal: 1,
    domainsChecked: 1,
  },
  reportInclusion: {
    defaultIncludedReportCount: 3,
    operatorIncludedReportCount: 1,
  },
  complianceTrend: {
    direction: "declined",
    startScore: 86,
    endScore: 72,
    domainsCompared: 1,
  },
  previousPeriod: {
    period: {
      key: "2026-07-31T00:00:00.000Z/2026-08-01T00:00:00.000Z",
      start: "2026-07-31T00:00:00.000Z",
      end: "2026-08-01T00:00:00.000Z",
    },
    messageCount: 960,
    alignedPassRate: 0.95,
    reportCount: 3,
  },
  topSources: [
    { name: "Example Mail", messageCount: 900, alignedMessageCount: 855 },
    {
      name: "Unidentified source",
      messageCount: 300,
      alignedMessageCount: 225,
    },
  ],
  domains: [
    {
      policyDomain: "example.invalid",
      posture: "action-needed",
      messageCount: 1200,
      alignedPassRate: 0.9,
      reportCount: 4,
      assessmentScore: 72,
      assessmentGrade: "C",
      criticalFindings: 1,
      warningFindings: 2,
      detail: "A published policy needs operator review.",
    },
  ],
  findings: [
    {
      policyDomain: "example.invalid",
      title: "DMARC policy is not enforcing",
      status: "fail",
      severity: "critical",
      detail: "Observed policy: none",
    },
  ],
  changes: [
    {
      policyDomain: "example.invalid",
      at: "2026-08-01T12:00:00.000Z",
      description: "Aligned pass rate changed from 96% to 90%.",
    },
  ],
};

describe("scheduled report formats", () => {
  it("renders a detailed technical report with evidence and caveats", () => {
    const report = renderTechnicalReport(snapshot);

    expect(report).toContain("# Technical DMARC report");
    expect(report).toContain("DMARC policy is not enforcing");
    expect(report).toContain("Assessment score: 72 (C)");
    expect(report).toContain("Aligned pass rate: 90%");
    expect(report).toContain("This report does not infer missing data as a pass.");
  });

  it("renders a self-contained stakeholder HTML report with decision-useful sections", () => {
    const summary = renderStakeholderSummary(snapshot);

    expect(summary).toContain("<!doctype html>");
    expect(summary).toContain("<title>DMARC posture summary</title>");
    expect(summary).toContain("Compliance trend");
    expect(summary).toContain("Declined from 86 to 72");
    expect(summary).toContain("Messages observed");
    expect(summary).toContain("1,200");
    expect(summary).toContain("Top sending sources");
    expect(summary).toContain("Example Mail");
    expect(summary).toContain("Current posture");
    expect(summary).toContain("Aligned pass rate");
    expect(summary).toContain("90%");
    expect(summary).toContain("25% more messages than the previous period");
    expect(summary).toContain("5 percentage points lower than the previous period");
    expect(summary).toContain("Notable changes");
    expect(summary).toContain("Open issues");
    expect(summary).toContain("Action needed");
    expect(summary).not.toMatch(/<(?:link|img|script)\b/iu);
    expect(summary).not.toMatch(/\s(?:href|src)=/iu);
    expect(summary).not.toContain("Assessment score: 72 (C)");
    expect(summary).not.toContain("Technical DMARC report");
  });

  it("renders a bounded structured-text email summary with posture, changes, and attention", () => {
    const summary = renderPeriodicSummaryText(snapshot);

    expect(summary).toContain("Posture: Action needed");
    expect(summary).toContain("Messages observed: 1200");
    expect(summary).toContain("Aligned pass rate: 90%");
    expect(summary).toContain(
      "Previous period: 25% more messages; 5 percentage points lower pass rate",
    );
    expect(summary).toContain("Needs attention:");
    expect(summary).toContain("DMARC policy is not enforcing");
  });

  it("prioritises actionable critical findings and discloses omitted attention items", () => {
    const lowerPriority = Array.from({ length: 5 }, (_, index) => ({
      policyDomain: `skipped-${String(index)}.example.invalid`,
      title: `Skipped check ${String(index)}`,
      status: "skipped" as const,
      severity: "warn" as const,
      detail: null,
    }));
    const critical = {
      policyDomain: "critical.example.invalid",
      title: "Critical policy failure",
      status: "fail" as const,
      severity: "critical" as const,
      detail: "Review immediately.",
    };

    const summary = periodicSummaryData({
      ...snapshot,
      findings: [...lowerPriority, critical],
    });

    expect(summary.attentionItems).toHaveLength(5);
    expect(summary.attentionItems[0]).toMatchObject({ title: "Critical policy failure" });
    expect(summary.attentionItemCount).toBe(6);
    expect(summary.attentionItemsOmitted).toBe(1);
  });

  it("escapes hostile summary values in HTML and distinguishes unavailable comparisons", () => {
    const report = renderStakeholderSummary({
      ...snapshot,
      previousPeriod: {
        period: {
          key: "2026-07-31T00:00:00.000Z/2026-08-01T00:00:00.000Z",
          start: "2026-07-31T00:00:00.000Z",
          end: "2026-08-01T00:00:00.000Z",
        },
        messageCount: null,
        alignedPassRate: null,
        reportCount: null,
      },
      findings: [
        {
          policyDomain: "hostile.example.invalid",
          title: '<img src=x onerror="alert(1)">',
          status: "fail",
          severity: "critical",
          detail: "<&>",
        },
      ],
    });

    expect(report).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(report).not.toContain('<img src=x onerror="alert(1)">');
    expect(report).toContain("Previous-period comparison unavailable");
    expect(report).not.toContain("0% lower");
  });

  it("does not turn unavailable checks into a healthy stakeholder result", () => {
    const firstDomain = snapshot.domains.at(0);
    if (firstDomain === undefined) throw new Error("test fixture has no domain");
    const report = renderStakeholderSummary({
      ...snapshot,
      domains: [
        {
          ...firstDomain,
          posture: "could-not-check",
          criticalFindings: 0,
          warningFindings: 0,
        },
      ],
    });

    expect(report).toContain("Overall: Could not check");
    expect(report).toContain("No conclusion is drawn where data was unavailable.");
  });

  it("labels an unobserved period as unavailable instead of reporting zero measurements", () => {
    const report = renderStakeholderSummary({
      ...snapshot,
      totals: {
        messageCount: null,
        alignedMessageCount: null,
        failedMessageCount: null,
        reportCount: null,
        domainsTotal: 1,
        domainsChecked: 0,
      },
      complianceTrend: {
        direction: "unavailable",
        startScore: null,
        endScore: null,
        domainsCompared: 0,
      },
      topSources: [],
      domains: [],
      findings: [],
      changes: [],
    });

    expect(report).toContain("No report observations were available for this period");
    expect(report).toContain("Not measured");
    expect(report).toContain("Not enough assessment history was available");
    expect(report).not.toContain(">0<");
    expect(report).not.toContain("0%");
  });

  it("uses explicit top-source alignedPassRate when present and falls back to counts when omitted", () => {
    const report = renderStakeholderSummary({
      ...snapshot,
      topSources: [
        {
          name: "Oversized Mailer",
          messageCount: Number.MAX_SAFE_INTEGER,
          alignedMessageCount: 6_000_000_000_000_000,
          alignedPassRate: 0.5,
        },
        {
          name: "Legacy Mailer",
          messageCount: 200,
          alignedMessageCount: 150,
        },
        {
          name: "Unmeasured Mailer",
          messageCount: 0,
          alignedMessageCount: 0,
          alignedPassRate: null,
        },
      ],
    });

    expect(report).toContain(
      "<strong>Oversized Mailer</strong> — 9,007,199,254,740,991 messages; 50% aligned",
    );
    expect(report).not.toContain("66.61% aligned");
    expect(report).toContain("<strong>Legacy Mailer</strong> — 200 messages; 75% aligned");
    expect(report).toContain(
      "<strong>Unmeasured Mailer</strong> — 0 messages; alignment not measured",
    );
  });
});
