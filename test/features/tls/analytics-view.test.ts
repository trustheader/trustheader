import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { TlsRptAnalytics } from "../../../src/features/tls/analytics-model";
import { TlsRptAnalyticsView } from "../../../src/features/tls/analytics-view";

describe("TLS-RPT analytics view", () => {
  it("renders observed-delivery context, explanations, rankings, and coverage", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsRptAnalyticsView, { analytics: populatedAnalytics() }),
    );

    expect(markup).toContain("Reported TLS delivery");
    expect(markup).toContain("18 Aug 2026 - 19 Aug 2026 UTC");
    expect(markup).toContain('data-v2-list="tls"');
    expect(markup).toContain(
      "Public TLS-RPT submissions are not sender-verified and may be forged.",
    );
    expect(markup).not.toContain("Observed TLS delivery");
    expect(markup).not.toContain("real delivery sessions");
    expect(markup).not.toContain("proves that it reported");
    expect(markup).toContain("Successful sessions");
    expect(markup).toContain("Failed sessions");
    expect(markup).toContain("Policy-wide submitted sessions over time");
    expect(markup).toContain(
      "Policy-wide submitted totals by reporting period and policy MX target set",
    );
    expect(markup).toContain("Policy MX target set");
    expect(markup).not.toContain(">MX host<");
    expect(markup).toContain(
      "Successful and failed session totals are reported for the policy as a whole and cannot be attributed to an individual MX host.",
    );
    expect(markup).toContain("MX host rankings use failure details only.");
    expect(markup).toContain("The receiving server presented an expired certificate.");
    expect(markup).toContain("1. mx-a.invalid");
    expect(markup).toContain("Receiver Alpha");
    expect(markup).toContain("Reporting-sender coverage");
    expect(markup).toContain("Certificate health by MX host");
    expect(markup).toContain('data-status="info"');
    expect(markup).toContain("</svg>Inconclusive</span>");
    expect(markup).not.toContain("</svg>Observed</span>");
    expect(markup).toContain("Observed TLS-RPT failure detail");
    expect(markup).toContain("does not safely join a certificate result type");
    expect(markup).toContain("Certificate health limitations");
    expect(markup).toContain("silence is not evidence of healthy delivery");
    expect(markup).toContain("cannot be assigned to per-host history");
    expect(markup).toContain("<table");
    expect(markup).toContain('scope="col"');
    expect(markup).toContain('aria-label="Scrollable TLS delivery results"');
    expect(markup).toContain('role="region"');
    expect(markup).toContain('tabindex="0"');
  });

  it("treats an empty reporting range as missing coverage, never as success", () => {
    const analytics: TlsRptAnalytics = {
      policyDomain: "example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
      totals: { successfulSessions: 0, failedSessions: 0 },
      timeSeries: [],
      failureTypes: [],
      failingMxHosts: [],
      reporters: [],
    };

    const markup = renderToStaticMarkup(createElement(TlsRptAnalyticsView, { analytics }));

    expect(markup).toContain("No TLS delivery reports were received");
    expect(markup).toContain("Missing coverage is not evidence that delivery succeeded.");
    expect(markup).toContain(
      "Public TLS-RPT submissions are not sender-verified and may be forged.",
    );
    expect(markup).toContain("_smtp._tls.example.invalid");
    expect(markup).toContain("v=TLSRPTv1");
    expect(markup).toContain('/domains/example.invalid"');
    expect(markup).not.toContain("All delivery sessions succeeded");
  });

  it("shows optional _smtp._tls DNS status and expected reporting addresses in the empty state", () => {
    const analytics: TlsRptAnalytics = {
      policyDomain: "example.invalid",
      receivedSince: "2026-08-01T00:00:00.000Z",
      totals: { successfulSessions: 0, failedSessions: 0 },
      timeSeries: [],
      failureTypes: [],
      failingMxHosts: [],
      reporters: [],
    };
    const token = "a".repeat(48);
    const props = {
      analytics,
      tlsReporting: {
        kind: "tls-reporting" as const,
        required: false as const,
        name: "_smtp._tls.example.invalid",
        expected: `v=TLSRPTv1; rua=mailto:${token}@reports.example.invalid`,
        expectedDestinations: [
          `mailto:${token}@reports.example.invalid`,
          "https://mta-sts.example.invalid/v1/tls",
        ],
        observed: [],
        status: "missing" as const,
        checkedAt: "2026-08-18T11:00:00.000Z",
        detail:
          "No TXT record exists at _smtp._tls.example.invalid. TLS reporting is optional; publish this record if you want mail senders to submit TLS delivery reports.",
      },
    };

    const markup = renderToStaticMarkup(createElement(TlsRptAnalyticsView, props));

    expect(markup).toContain("Not published");
    expect(markup).toContain("Optional");
    expect(markup).toContain("_smtp._tls.example.invalid");
    expect(markup).toContain(`v=TLSRPTv1; rua=mailto:${token}@reports.example.invalid`);
    expect(markup).toContain(`mailto:${token}@reports.example.invalid`);
    expect(markup).toContain("https://mta-sts.example.invalid/v1/tls");
    expect(markup).toContain('/domains/example.invalid"');
  });

  it("surfaces truncation and saturation notices when present", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsRptAnalyticsView, {
        analytics: {
          ...populatedAnalytics(),
          totals: { successfulSessions: Number.MAX_SAFE_INTEGER, failedSessions: 45 },
          truncated: true,
          saturated: true,
        },
      }),
    );

    expect(markup).toContain("exceeded the 5,000-row display limit");
    expect(markup).toContain("9,007,199,254,740,991");
  });

  it("uses pre-clamp successRate for saturated points and suppresses missing ratios when saturated", () => {
    const withPreClampRate = renderToStaticMarkup(
      createElement(TlsRptAnalyticsView, {
        analytics: {
          ...populatedAnalytics(),
          saturated: true,
          timeSeries: [
            {
              periodStart: 1_787_011_200,
              periodEnd: 1_787_097_600,
              policyMxTargets: ["mx-a.invalid"],
              successfulSessions: Number.MAX_SAFE_INTEGER,
              failedSessions: Number.MAX_SAFE_INTEGER,
              successRate: 90.909,
              saturated: true,
            },
          ],
        },
      }),
    );
    expect(withPreClampRate).toContain("90.9%");
    expect(withPreClampRate).not.toContain("50.0%");

    const withoutPreClampRate = renderToStaticMarkup(
      createElement(TlsRptAnalyticsView, {
        analytics: {
          ...populatedAnalytics(),
          saturated: true,
          timeSeries: [
            {
              periodStart: 1_787_011_200,
              periodEnd: 1_787_097_600,
              policyMxTargets: ["mx-a.invalid"],
              successfulSessions: Number.MAX_SAFE_INTEGER,
              failedSessions: Number.MAX_SAFE_INTEGER,
              saturated: true,
            },
          ],
        },
      }),
    );
    expect(withoutPreClampRate).toContain("Not available");
    expect(withoutPreClampRate).not.toContain("50.0%");
  });
});

function populatedAnalytics(): TlsRptAnalytics {
  return {
    policyDomain: "example.invalid",
    receivedSince: "2026-08-01T00:00:00.000Z",
    totals: { successfulSessions: 160, failedSessions: 45 },
    timeSeries: [
      {
        periodStart: 1_787_011_200,
        periodEnd: 1_787_097_600,
        policyMxTargets: ["mx-a.invalid", "mx-b.invalid"],
        successfulSessions: 90,
        failedSessions: 10,
      },
    ],
    failureTypes: [
      {
        resultType: "certificate-expired",
        failedSessions: 20,
        explanation: "The receiving server presented an expired certificate.",
        registered: true,
      },
    ],
    failingMxHosts: [
      {
        rank: 1,
        mxHost: "mx-a.invalid",
        failedSessions: 30,
      },
    ],
    reporters: [
      {
        reporter: "Receiver Alpha",
        reportCount: 2,
        firstPeriodStart: 1_787_011_200,
        lastPeriodEnd: 1_787_184_000,
        successfulSessions: 130,
        failedSessions: 30,
      },
    ],
  };
}
