import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import AssessmentSurface from "../../../src/features/assessments/assessment-surface.jsx";
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
} from "../../../src/features/assessments/projection";

describe("assessment product surface", () => {
  it("renders skipped checks, remediation, history, selector limits, and missing DNS prominently", () => {
    const run = {
      id: 2,
      policyDomain: "example.invalid",
      startedAt: "2026-08-18T00:00:00Z",
      finishedAt: "2026-08-18T00:00:01Z",
      score: 0,
      grade: "F",
      outcome: "partial",
      errorCode: null,
      findings: [
        {
          checkId: "dkim-record",
          status: "skipped",
          severity: "critical",
          observed: null,
          expected: "v=DKIM1; p=...",
          detail: "DNS lookup timed out.",
        },
      ],
    };
    const catalogue = [
      {
        id: "dkim-record",
        category: "dkim",
        title: "DKIM record",
        severity: "critical",
        whatItInspects: "DKIM record",
        rationale: "Mail needs a verifiable key.",
        severityJustification: "Mail needs a verifiable key.",
        remediation: "Publish the exact DKIM key after validating it.",
        prerequisites: [],
      },
    ];
    const selectorHealth = projectSelectorHealth(
      "example.invalid",
      [
        {
          tenantId: "tenant-a",
          selector: "active",
          sourceIp: "192.0.2.1",
          bucketDate: "2026-08-18",
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_184_000,
          passMessages: 0,
          totalMessages: 10,
        },
      ],
      [
        {
          domain: "example.invalid",
          selector: "active",
          sourceIps: ["192.0.2.1"],
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_184_000,
          dnsName: "active._domainkey.example.invalid",
          posture: "missing",
          record: null,
          key: null,
          stale: false,
          detail: "No record.",
          remediation: "Publish and overlap a replacement.",
        },
      ],
    );
    const complianceTrend = projectComplianceTrend(
      "example.invalid",
      [
        {
          bucketDate: "2026-08-18",
          policyEvaluatedDkim: "pass",
          policyEvaluatedSpf: "fail",
          messageCount: 10,
          sampleInterval: 1,
        },
      ],
      { rangeDays: 7, endDate: "2026-08-18" },
    );

    const markup = renderToStaticMarkup(
      createElement(AssessmentSurface, {
        history: projectAssessmentHistory([run]),
        detail: projectAssessmentDetail(run, catalogue),
        selectorHealth,
        complianceTrend,
        onRunSelect: () => undefined,
        onRangeChange: () => undefined,
      }),
    );

    expect(markup).toContain("Assessment history");
    expect(markup).toContain('href="/assessments?policyDomain=example.invalid&amp;runId=2"');
    expect(markup).toContain('data-v2-findings="assessments"');
    expect(markup).toContain('aria-label="Filter assessment findings"');
    expect(markup).toContain('data-status="skipped"');
    expect(markup).toContain('aria-label="SKIPPED, DKIM record"');
    expect(markup).toContain("○ SKIPPED");
    expect(markup).toContain("Skipped - not a pass.");
    expect(markup).toContain("DNS lookup timed out.");
    expect(markup).toContain("Recommended fix");
    expect(markup).toContain("Expected");
    expect(markup).toContain('href="#check-catalogue-dkim-record"');
    expect(markup).toContain('id="check-catalogue-dkim-record"');
    expect(markup).toContain('data-best-effort="true"');
    expect(markup).toContain('data-complete="false"');
    expect(markup).toContain("Best-effort, incomplete selector catalogue.");
    expect(markup).toContain("DNS record missing - mail using this selector fails DKIM");
    expect(markup).toContain('aria-label="Compliance trend chart"');
    expect(markup).toContain("w-full max-w-full overflow-x-auto");
  });

  it("renders the v2 fact strip, segmented finding filters, and separate outcome words", () => {
    const policyDomain = "example.invalid";
    const detail = {
      runId: 22,
      policyDomain,
      startedAt: "2026-08-19T09:12:00Z",
      finishedAt: "2026-08-19T09:12:01Z",
      outcome: "completed",
      errorCode: null,
      score: {
        recordedScore: 78.4,
        derivedScore: 78.4,
        grade: "C",
        earnedWeight: 58.8,
        availableWeight: 75,
        skippedCount: 1,
        components: [],
      },
      groups: [
        {
          category: "spf",
          findings: [
            {
              checkId: "spf-record",
              category: "spf",
              title: "SPF record",
              status: "fail",
              severity: "critical",
              observed: "v=spf1 -all",
              expected: "v=spf1 include:sender.example -all",
              detail: null,
              skipReason: null,
              remediation: "Publish the required SPF mechanism.",
              catalogueAnchor: "check-catalogue-spf-record",
            },
          ],
        },
        {
          category: "dkim",
          findings: [
            {
              checkId: "dkim-record",
              category: "dkim",
              title: "DKIM record",
              status: "pass",
              severity: "critical",
              observed: "A valid key was observed.",
              expected: null,
              detail: null,
              skipReason: null,
              remediation: "Keep a valid DKIM key published.",
              catalogueAnchor: "check-catalogue-dkim-record",
            },
          ],
        },
        {
          category: "dmarc",
          findings: [
            {
              checkId: "dmarc-record",
              category: "dmarc",
              title: "DMARC record",
              status: "warn",
              severity: "warn",
              observed: "p=none",
              expected: "p=quarantine or p=reject",
              detail: null,
              skipReason: null,
              remediation: "Move the policy to an enforcement mode.",
              catalogueAnchor: "check-catalogue-dmarc-record",
            },
          ],
        },
        {
          category: "tls",
          findings: [
            {
              checkId: "tls-mta-sts",
              category: "tls",
              title: "MTA-STS policy",
              status: "skipped",
              severity: "info",
              observed: null,
              expected: null,
              detail: "No policy file was found.",
              skipReason: "No policy file was found.",
              remediation: "Publish an MTA-STS policy before assessing it.",
              catalogueAnchor: "check-catalogue-tls-mta-sts",
            },
          ],
        },
        {
          category: "other",
          findings: [
            {
              checkId: "other-error",
              category: "other",
              title: "External check failed",
              status: "error",
              severity: "critical",
              observed: null,
              expected: null,
              detail: "The external check returned an error.",
              skipReason: null,
              remediation: "Retry when the external service is available.",
              catalogueAnchor: "check-catalogue-other-error",
            },
            {
              checkId: "other-info",
              category: "other",
              title: "Informational result",
              status: "info",
              severity: "info",
              observed: "No action required.",
              expected: null,
              detail: null,
              skipReason: null,
              remediation: "Continue monitoring.",
              catalogueAnchor: "check-catalogue-other-info",
            },
          ],
        },
      ],
      catalogue: [],
    };
    const complianceTrend = projectComplianceTrend(
      policyDomain,
      [
        {
          bucketDate: "2026-08-19",
          policyEvaluatedDkim: "pass",
          policyEvaluatedSpf: "pass",
          messageCount: 10,
          sampleInterval: 1,
        },
      ],
      { rangeDays: 7, endDate: "2026-08-19" },
    );

    const markup = renderToStaticMarkup(
      createElement(AssessmentSurface, {
        history: [
          {
            runId: 22,
            policyDomain,
            startedAt: "2026-08-19T09:12:00Z",
            finishedAt: "2026-08-19T09:12:01Z",
            score: 78.4,
            grade: "C",
            outcome: "completed",
            errorCode: null,
            scoreChange: -12.8,
            repeatCount: 3,
          },
        ],
        detail,
        selectorHealth: {
          policyDomain,
          catalogueCoverage: {
            bestEffort: true,
            complete: false,
            limitation: "Selector coverage is best-effort.",
          },
          selectors: [],
        },
        complianceTrend,
        onRangeChange: () => undefined,
      }),
    );

    expect(markup).toContain("Domain posture");
    expect(markup).toContain('aria-label="Assessment score"');
    expect(markup).toContain('data-v2-stat-strip="assessments"');
    expect(markup).toContain('data-presentation="rounded-score"');
    expect(markup).toContain(">78</span>");
    expect(markup).toContain("grade C");
    expect(markup).toContain("58.80 / 75.00");
    expect(markup).toContain("earned weight over available");
    expect(markup).toContain(
      "1 check was skipped and excluded from both the numerator and the denominator.",
    );
    expect(markup).toContain("Need action");
    expect(markup).toContain("Passing");
    expect(markup).toContain("Could not run");
    expect(markup).toContain("Informational");
    expect(markup).toMatch(/data-category="spf"[^>]*data-status="fail"/);
    expect(markup).toMatch(/data-category="dkim"[^>]*data-status="pass"/);
    expect(markup).toMatch(/data-category="dmarc"[^>]*data-status="warn"/);
    expect(markup).toMatch(/data-category="tls"[^>]*data-status="skipped"/);
    expect(markup).toContain("● FAIL");
    expect(markup).toContain("◆ WARN");
    expect(markup).toContain("● ERROR");
    expect(markup).toContain("○ SKIPPED");
    expect(markup).toContain("▫ INFO");
    expect(markup).toContain("■ PASS");
    expect(markup).toContain("Skipped - not a pass.");
    expect(markup.indexOf("● FAIL")).toBeLessThan(markup.indexOf("■ PASS"));
    expect(markup).toContain("Assessment history");
    expect(markup).toContain("3 identical consecutive runs");
    expect(markup).toContain("DKIM selector health");
    expect(markup.indexOf("Assessment results")).toBeLessThan(markup.indexOf("Assessment history"));
  });
});
