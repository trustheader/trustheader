import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DomainReportersPage, {
  domainFromReporterPath,
  ReporterCoverage,
  reporterCoveragePath,
  reporterCoverageState,
} from "../../src/client/domain-reporters.jsx";

const expectedReporterCoverage = {
  state: "not-configured",
  detail:
    "No expected-reporter catalogue is configured, so this view cannot identify a specific reporter as never reported.",
};

const stoppedReporter = {
  reporterName: "Example receiver",
  reportType: "dmarc-aggregate",
  firstReceivedAt: "2026-08-01T00:00:00.000Z",
  lastReceivedAt: "2026-08-20T00:00:00.000Z",
  receivedReportCount: 3,
  zeroVolumeReportCount: 1,
  cadenceHours: 24,
  timeSinceLastReceiptHours: 120,
  stoppedAfterHours: 72,
  status: "stopped-reporting",
};

describe("reporter coverage domain section", () => {
  it("uses the exact reporter-coverage route and decodes only the reporter section path", () => {
    expect(reporterCoveragePath("example.invalid")).toBe(
      "/api/v1/reporter-coverage?policyDomain=example.invalid",
    );
    expect(domainFromReporterPath("/domains/example.invalid/reporters")).toBe("example.invalid");
    expect(domainFromReporterPath("/domains/example.invalid/dkim-keys")).toBeNull();
  });

  it("renders a populated stopped-reporting gap without turning absent reporters into zero volume", () => {
    const markup = renderToStaticMarkup(
      createElement(ReporterCoverage, {
        domain: "example.invalid",
        data: reporterCoverageState({
          policyDomain: "example.invalid",
          receiptEvidence: "available",
          expectedReporterCoverage,
          reporters: [stoppedReporter],
        }),
      }),
    );

    expect(markup).toContain("Example receiver");
    expect(markup).toContain("DMARC aggregate");
    expect(markup).toContain("Stopped reporting: no receipt for 5 days");
    expect(markup).toContain("1 received report had zero records.");
    expect(markup).toContain("Never-reported reporters");
    expect(markup).toContain("cannot identify a specific reporter as never reported");
    expect(
      renderToStaticMarkup(
        createElement(DomainReportersPage, { pathname: "/domains/example.invalid/reporters" }),
      ),
    ).toContain('data-v2-list="reporters"');
  });

  it("renders receipt absence as absence rather than a zero-volume report", () => {
    const markup = renderToStaticMarkup(
      createElement(ReporterCoverage, {
        domain: "example.invalid",
        data: reporterCoverageState({
          policyDomain: "example.invalid",
          receiptEvidence: "no-receipts",
          expectedReporterCoverage,
          reporters: [],
        }),
      }),
    );

    expect(markup).toContain("No aggregate or TLS report receipts observed");
    expect(markup).toContain("absence of evidence, not a zero-volume report");
    expect(markup).not.toContain("0 received reports");
  });

  it("renders an invalid response as recoverable failure rather than empty coverage", () => {
    const markup = renderToStaticMarkup(
      createElement(ReporterCoverage, {
        domain: "example.invalid",
        data: null,
        onRetry: () => undefined,
      }),
    );

    expect(markup).toContain("Reporter coverage could not be read");
    expect(markup).toContain('aria-label="Retry loading reporter coverage"');
    expect(markup).not.toContain("No aggregate or TLS report receipts observed");
  });
});
