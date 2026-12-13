import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainBimiPage, {
  BimiReportingState,
  domainBimiReportingHref,
  domainHostedBimiHref,
  validBimiReporting,
} from "../../src/client/domain-bimi.jsx";

describe("hosted BIMI domain section", () => {
  it("has the tenant-scoped API path and explains the validation boundary", () => {
    expect(domainHostedBimiHref("brand.example.invalid")).toBe(
      "/api/v1/domains/brand.example.invalid/hosted-bimi",
    );
    expect(domainBimiReportingHref("brand.example.invalid")).toBe(
      "/api/v1/domains/brand.example.invalid/bimi-reporting",
    );
    const markup = renderToStaticMarkup(
      createElement(DomainBimiPage, { domain: "brand.example.invalid" }),
    );
    expect(markup).toContain("Hosted BIMI for brand.example.invalid");
    expect(markup).toContain("validity window, chain linkage, and leaf DNS name");
    expect(markup).toContain("Certificate authority trust is not established");
    expect(markup).toContain("BIMI reporting evidence");
    expect(markup).toContain("does not claim DNS, authentication, or brand-posture success");
    expect(markup).toContain('data-v2-list="bimi"');
    expect(markup).not.toContain("Not yet available.");
  });

  it("accepts only the explicit absent or typed available/malformed reporting states", () => {
    const projection = {
      status: "available",
      draftVersion: "draft-adams-bimi-reporting-11",
      namespace: "urn:example:bimi-reporting:draft-11",
      issues: [],
      domains: [],
    };
    expect(
      validBimiReporting({
        policyDomain: "brand.example.invalid",
        state: "absent",
        namespace: null,
        reportId: null,
        observedAt: null,
        issues: [],
        projection: null,
      }),
    ).toBe(true);
    expect(
      validBimiReporting({
        policyDomain: "brand.example.invalid",
        state: "available",
        namespace: projection.namespace,
        reportId: 42,
        observedAt: "2026-08-26T00:00:00.000Z",
        issues: [],
        projection,
      }),
    ).toBe(true);
    expect(
      validBimiReporting({
        policyDomain: "brand.example.invalid",
        state: "available",
        namespace: projection.namespace,
        reportId: 42,
        observedAt: "2026-08-26T00:00:00.000Z",
        issues: [],
        projection: { ...projection, status: "malformed" },
      }),
    ).toBe(false);
  });

  it("keeps available reporting evidence neutral because it is provenance, not a posture pass", () => {
    const markup = renderToStaticMarkup(
      createElement(BimiReportingState, {
        data: {
          state: "available",
          namespace: "urn:example:bimi-reporting",
          reportId: 42,
          observedAt: "2026-08-26T00:00:00.000Z",
          issues: [],
          projection: { domains: [] },
        },
      }),
    );
    expect(markup).toContain('data-status="info"');
    expect(markup).toContain("</svg>Available report evidence</span>");
    expect(markup).not.toContain('data-status="ok"');
  });
});
