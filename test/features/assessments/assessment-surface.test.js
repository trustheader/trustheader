import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import AssessmentSurface, {
  AssessmentPostureTiles,
} from "../../../src/features/assessments/assessment-surface.jsx";
import lookupCountPlugin from "../../../src/assessment/checks/spf/lookup-count";
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
} from "../../../src/features/assessments/projection";

describe("assessment product surface", () => {
  it("makes large address counts readable without discarding the measured integer", () => {
    const observed = "256 IPv4 and 1208925819614629174706176 IPv6 addresses statically enumerable";
    const detail = projectAssessmentDetail(
      {
        id: 1,
        policyDomain: "sender.test",
        outcome: "complete",
        findings: [
          {
            checkId: "spf-address-space",
            severity: "warn",
            status: "warn",
            observed,
            expected: null,
            detail: null,
          },
        ],
      },
      [
        {
          ...lookupCountPlugin.check,
          id: "spf-address-space",
          whatItInspects: "SPF address space",
          severityJustification: "Large address range",
        },
      ],
    );
    const markup = renderToStaticMarkup(createElement(AssessmentPostureTiles, { detail }));
    expect(markup).toContain("256 IPv4 and ≈1.21 × 10^24 IPv6 addresses statically enumerable");
    expect(markup).toContain(`Exact address counts</summary><code>${observed}</code>`);
  });

  it("renders persisted legacy SPF detail without exposing its JSON", () => {
    const row = {
      term: "include:<script>evil</script>",
      kind: "include",
      directLookupTerms: 1,
      descendantLookupTerms: 2,
      totalLookupTerms: 3,
    };
    const persisted = `Global lookup tree: ${JSON.stringify({ domain: "sender.test", terms: [] })} Lookup-cost attribution: ${JSON.stringify([row])}. Review-only remediation: ${JSON.stringify({ safeToPublish: false })}.`;
    const render = (text) => {
      const detail = projectAssessmentDetail(
        {
          id: 1,
          policyDomain: "sender.test",
          outcome: "complete",
          findings: [
            {
              checkId: "spf-lookup-count",
              severity: "warn",
              status: "fail",
              observed: "11 lookup terms",
              expected: "At most 10 DNS lookup terms",
              detail: text,
            },
          ],
        },
        [
          {
            ...lookupCountPlugin.check,
            whatItInspects: "SPF tree",
            severityJustification: "Lookup budget",
          },
        ],
      );
      expect(detail.score.derivedScore).toBe(0);
      return renderToStaticMarkup(createElement(AssessmentPostureTiles, { detail }));
    };
    const markup = render(persisted);
    expect(markup).toContain("DNS lookup budget: 11 / 10 terms");
    expect(
      render(`A recursive include or redirect loop is a permanent error. ${persisted}`),
    ).toContain("A recursive include or redirect loop is a permanent error.");
    expect(markup).toContain(
      "include:&lt;script&gt;evil&lt;/script&gt;: 3 lookup terms (1 direct + 2 descendants)",
    );
    expect(markup).toContain("Lookup-cost attribution:");
    expect(markup).not.toContain("{&quot;");
    expect(markup).not.toContain("<script>");
    expect(render(persisted.replace('"totalLookupTerms":3', '"totalLookupTerms":9'))).toContain(
      "Historical SPF detail unavailable",
    );
    expect(render("Global lookup tree: {broken}")).not.toContain("{broken}");
    expect(render(`Global lookup tree: ${"x".repeat(70000)}`)).toContain(
      "Historical SPF detail unavailable",
    );
    expect(
      render(persisted.replace(JSON.stringify([row]), JSON.stringify(Array(200).fill(row)))),
    ).toContain("Further SPF detail omitted");
    expect(render("Plain SPF explanation.")).toContain("Plain SPF explanation.");
  });
  it("renders the real SPF lookup finding as readable count and per-include costs", async () => {
    const records = {
      "sender.test": "v=spf1 include:outer.test -all",
      "outer.test": "v=spf1 include:inner.test a -all",
      "inner.test": "v=spf1 ip4:192.0.2.1 -all",
    };
    const finding = await lookupCountPlugin.check.run({
      domain: "sender.test",
      resolver: {
        async query(name, type) {
          const record = type === "TXT" ? records[name.replace(/\.$/, "")] : undefined;
          return {
            transport: "json",
            resolver: "primary",
            message: {
              Status: 0,
              Answer: record === undefined ? [] : [{ name, type: 16, TTL: 300, data: record }],
            },
          };
        },
      },
    });
    expect(finding.status).toBe("pass");
    expect(finding.observed).toBe("3 lookup terms");
    expect(finding.expected).toBe("At most 10 DNS lookup terms");
    const detail = projectAssessmentDetail(
      {
        id: 1,
        policyDomain: "sender.test",
        outcome: "complete",
        findings: [{ ...finding, severity: "warn" }],
      },
      [
        {
          ...lookupCountPlugin.check,
          whatItInspects: "SPF tree",
          severityJustification: "Lookup budget",
        },
      ],
    );
    const markup = renderToStaticMarkup(createElement(AssessmentPostureTiles, { detail }));
    expect(markup).toContain("DNS lookup budget: 3 / 10 terms");
    expect(markup).toContain("include:outer.test: 3 lookup terms (1 direct + 2 descendants)");
    expect(markup).toContain("include:inner.test: 1 lookup term (1 direct + 0 descendants)");
    expect(markup).not.toContain("Global lookup tree:");
    expect(markup).not.toContain("&quot;lookup");
    expect(markup).not.toContain("{&quot;");
    expect(markup).toContain("No literal-address proposal was produced");
  });
  it("escapes hostile text in finding details without interpreting it as markup", () => {
    const detail = projectAssessmentDetail(
      {
        id: 1,
        policyDomain: "sender.test",
        outcome: "complete",
        findings: [
          {
            checkId: "spf-lookup-count",
            severity: "warn",
            status: "fail",
            observed: "11 lookup terms",
            expected: "At most 10 DNS lookup terms",
            detail:
              "DNS lookup budget: 11 / 10 terms.\ninclude:<script>alert(1)</script>: 1 lookup term.",
          },
        ],
      },
      [
        {
          ...lookupCountPlugin.check,
          whatItInspects: "SPF tree",
          severityJustification: "Lookup budget",
        },
      ],
    );
    const markup = renderToStaticMarkup(createElement(AssessmentPostureTiles, { detail }));
    expect(markup).toContain("include:&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markup).not.toContain("<script>");
    expect(markup).toContain("whitespace-pre-line");
    expect(detail.score.derivedScore).toBe(0);
  });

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
    expect(markup).toContain('aria-label="Skipped, DKIM record"');
    expect(markup).toContain("</svg>Skipped</span>");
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
              checkId: "dkim-observed-selector-records",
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
              checkId: "dmarc-policy",
              category: "dmarc",
              title: "DMARC record",
              status: "warn",
              severity: "warn",
              observed: "p=none",
              expected: "p=quarantine or p=reject",
              detail: null,
              skipReason: null,
              remediation: "Move the policy to an enforcement mode.",
              catalogueAnchor: "check-catalogue-dmarc-policy",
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
    const finding = (category) =>
      markup.match(
        new RegExp(`<article[^>]*data-category="${category}"[^>]*>[\\s\\S]*?</article>`),
      )?.[0];
    expect(finding("spf"), "failed SPF finding should link to Hosted SPF").toContain(
      'href="/domains/example.invalid/hosted-spf"',
    );
    expect(finding("dmarc"), "DMARC warning should link to Records").toContain(
      'href="/domains/example.invalid"',
    );
    expect(finding("dkim")).not.toContain('href="/domains/');
    expect(finding("tls")).not.toContain('href="/domains/');
    expect(finding("other")).not.toContain('href="/domains/');
    expect(markup).toContain("</svg>Fail</span>");
    expect(markup).toContain("</svg>Warning</span>");
    expect(markup).toContain("</svg>Error</span>");
    expect(markup).toContain("</svg>Skipped</span>");
    expect(markup).toContain("</svg>Information</span>");
    expect(markup).toContain("</svg>Pass</span>");
    expect(markup).toContain("Skipped - not a pass.");
    expect(markup.indexOf("</svg>Fail</span>")).toBeLessThan(markup.indexOf("</svg>Pass</span>"));
    expect(markup).toContain("Assessment history");
    expect(markup).toContain("3 identical consecutive runs");
    expect(markup).toContain("DKIM selector health");
    expect(markup.indexOf("Assessment results")).toBeLessThan(markup.indexOf("Assessment history"));
  });
});
