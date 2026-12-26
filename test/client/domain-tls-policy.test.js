import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainTlsPolicyPage, {
  domainTlsPolicyHref,
  TlsPolicyEffectiveness,
} from "../../src/client/domain-tls-policy.jsx";

describe("domain TLS policy effectiveness", () => {
  it("uses exactly one encoded API request path", () => {
    expect(domainTlsPolicyHref("example.invalid/path")).toBe(
      "/api/v1/tls-policy-effectiveness?policyDomain=example.invalid%2Fpath",
    );
  });

  it("renders served version evidence and separates policy-attributable failures", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, {
        domain: "example.invalid",
        data: {
          policyDomain: "example.invalid",
          evidenceAvailability: "available",
          servedPolicies: [
            {
              policyId: "testing-1",
              mode: "testing",
              mxPatterns: ["mx.example.invalid"],
              maxAge: 86400,
              publishedAt: "2026-08-01T00:00:00.000Z",
            },
          ],
          periods: [
            {
              reportId: 11,
              reporter: "Example receiver",
              periodStart: 1_775_347_200,
              periodEnd: 1_775_433_600,
              policyType: "sts",
              successfulSessions: 120,
              failedSessions: 5,
              attribution: "available",
              candidatePolicies: [{ policyId: "testing-1", mode: "testing" }],
            },
          ],
          failures: [
            {
              resultType: "sts-policy-fetch-error",
              failedSessions: 2,
              category: "mta-sts-policy",
            },
            {
              resultType: "tlsa-invalid",
              failedSessions: 3,
              category: "unrelated-policy",
            },
          ],
          failureSummary: {
            policyAttributable: 2,
            deliveryPath: 0,
            unrelatedPolicy: 3,
            unknown: 0,
          },
          testingToEnforce: {
            state: "not-ready",
            policyId: "testing-1",
            reasons: ["MTA-STS policy failures were reported."],
          },
        },
      }),
    );

    expect(markup).toContain("testing-1");
    expect(markup).toContain("Testing");
    expect(markup).toContain("MTA-STS policy-attributable failures");
    expect(markup).toContain("Unrelated policy-family failures");
    expect(markup).toContain("Not ready to enforce");
    expect(markup).not.toContain("data-wave24-stub");
    expect(
      renderToStaticMarkup(createElement(DomainTlsPolicyPage, { domain: "example.invalid" })),
    ).toContain('data-v2-explorer="domain-tls-policy"');
  });

  it("links testing readiness to the existing Records promotion control", () => {
    const data = readinessFixture("ready-to-enforce");
    data.servedPolicies = [
      {
        policyId: "testing-1",
        mode: "testing",
        maxAge: 86400,
        publishedAt: "2026-08-01T00:00:00.000Z",
      },
    ];
    const markup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, { domain: "example.invalid", data }),
    );

    expect(markup).toContain('href="/domains/example.invalid#mtasts-promote"');
    expect(markup).not.toContain("<button");
  });

  it("renders no-report evidence as unknown", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, {
        domain: "example.invalid",
        data: {
          policyDomain: "example.invalid",
          evidenceAvailability: "no-reports",
          servedPolicies: [],
          periods: [],
          failures: [],
          failureSummary: {
            policyAttributable: 0,
            deliveryPath: 0,
            unrelatedPolicy: 0,
            unknown: 0,
          },
          testingToEnforce: {
            state: "cannot-evaluate",
            policyId: null,
            reasons: ["No TLS-RPT submissions were observed."],
          },
        },
      }),
    );

    expect(markup).toContain("No TLS reports to correlate");
    expect(markup).toContain("Unknown");
    expect(markup).not.toContain(">Ready to enforce<");
    expect(markup).not.toContain("#mtasts-promote");
  });

  it("keeps unknown readiness states ungraded rather than passing them", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, {
        domain: "example.invalid",
        data: readinessFixture("unknown-state"),
      }),
    );

    expect(markup).toContain("Enforcement readiness unknown");
    expect(markup).not.toContain('data-status="ok"');
  });

  it("renders cross-domain policy data as recoverable failure rather than empty evidence", () => {
    const markup = renderToStaticMarkup(
      createElement(TlsPolicyEffectiveness, {
        domain: "example.invalid",
        data: {
          policyDomain: "other.invalid",
          evidenceAvailability: "no-reports",
          servedPolicies: [],
          periods: [],
          failures: [],
          failureSummary: {
            policyAttributable: 0,
            deliveryPath: 0,
            unrelatedPolicy: 0,
            unknown: 0,
          },
          testingToEnforce: { state: "cannot-evaluate", policyId: null, reasons: [] },
        },
        onRetry: () => undefined,
      }),
    );

    expect(markup).toContain("TLS policy evidence could not be read");
    expect(markup).toContain('aria-label="Try again to load TLS policy evidence"');
    expect(markup).not.toContain("No TLS reports to correlate");
  });
});

function readinessFixture(state) {
  return {
    policyDomain: "example.invalid",
    evidenceAvailability: "available",
    servedPolicies: [],
    periods: [],
    failures: [],
    failureSummary: {
      policyAttributable: 0,
      deliveryPath: 0,
      unrelatedPolicy: 0,
      unknown: 0,
    },
    testingToEnforce: { state, policyId: null, reasons: [] },
  };
}
