import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AssessmentSurfaceGuidance,
  DomainPicker,
  DomainSelection,
  ReportSurfaceGuidance,
  TlsSurfacePage,
} from "../../src/client/product-surfaces.jsx";
import ReportsPage, {
  projectAuthenticityViewFromEvidence,
  RawDownloadLink,
  submitReportAuthenticityOverride,
} from "../../src/client/reports.jsx";

const emptyAlignment = {
  totalMessages: 0,
  compliantMessages: 0,
  failedMessages: 0,
  unknownMessages: 0,
  alignedPassRate: null,
  buckets: [],
  details: [],
};

const failureReportPrivacy = {
  retained: "Authentication and domain fields are retained.",
  discarded: "Local-parts and message content are discarded.",
  rawArchive: "Raw failure reports expire with derived data.",
};

afterEach(() => vi.useRealTimers());

describe("TrustHeader reports screen", () => {
  it("links every tenant-visible domain to the selected reports URL", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainPicker, {
        surface: "Reports",
        path: "/reports",
        policyDomain: null,
        domains: [{ domain: "first.example.invalid" }, { domain: "second.example.invalid" }],
      }),
    );

    expect(markup).toContain('aria-label="Choose a policy domain for Reports"');
    expect(markup).toContain('href="/reports?policyDomain=first.example.invalid"');
    expect(markup).toContain('href="/reports?policyDomain=second.example.invalid"');
    expect(markup).toContain("first.example.invalid");
    expect(markup).toContain("second.example.invalid");
  });

  it("shows the add-domain empty state only when the tenant has no domains", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainSelection, {
        surface: "Assessments",
        path: "/assessments",
        policyDomain: null,
        state: { status: "ready", data: { domains: [] } },
      }),
    );

    expect(markup).toContain("No monitored domains yet");
    expect(markup).toContain('href="/domains/new"');
    expect(markup).not.toContain("Choose a monitored domain");
  });

  it("loads the shared domain selector when TLS reporting has no selected domain", () => {
    const markup = renderToStaticMarkup(createElement(TlsSurfacePage));

    expect(markup).toContain("Loading monitored domains");
  });

  it("explains how report evidence leads to an operator action", () => {
    const markup = renderToStaticMarkup(createElement(ReportSurfaceGuidance));

    expect(markup).toContain('<details class="explanation" id="reports-guidance">');
    expect(markup).toContain('aria-controls="reports-guidance-content"');
    expect(markup).toContain("How to use report evidence");
    expect(markup).toContain("find sending sources that need attention");
    expect(markup).toContain("only when they belong to the selected domain");
  });

  it("explains how assessment evidence leads to verification", () => {
    const markup = renderToStaticMarkup(createElement(AssessmentSurfaceGuidance));

    expect(markup).toContain('<details class="explanation" id="assessments-guidance">');
    expect(markup).toContain('aria-controls="assessments-guidance-content"');
    expect(markup).toContain("How to use an assessment");
    expect(markup).toContain("run verification again");
    expect(markup).toContain("unavailable, not a pass");
    expect(markup).toContain("Skipped means the check did not apply");
    expect(markup).toContain("contributes neither a pass nor a failure");
  });

  it("explains report counts and domain alignment at their point of use", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: {},
        reports: [],
        failureReports: [],
        failureReportPrivacy: { retained: "Retained.", discarded: "Discarded.", rawArchive: "" },
        triageItems: [],
        sourceVolume: { rows: [] },
        alignment: { totalMessages: 0 },
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
        onReprocess: () => {},
      }),
    );

    expect(markup).toContain("What these report counts mean");
    expect(markup).toContain("sending observations inside them");
    expect(markup).toContain("What alignment means for this domain");
    expect(markup).toContain("identifies sending sources to investigate");
    expect(markup).toContain('data-point-of-use-explanation="report-counts"');
    expect(markup).toContain('aria-label="Report count meanings"');
    expect(markup).toContain('data-point-of-use-explanation="domain-alignment"');
  });

  it("projects include, exclude, and clear responses into the visible authenticity state", () => {
    const current = reportForStats("dmarc-aggregate", 2, 12).authenticity;
    const baseEvidence = {
      evidenceRecorded: true,
      authenticity: {
        envelopeFrom: "receiver.example.invalid",
        spfAligned: false,
        dkimAligned: false,
        assessedAt: "2026-08-20T00:00:00.000Z",
        detail: "Trusted sender authentication failed.",
        provenance: null,
        confidenceScore: 20,
        flagged: true,
        excludedFromAnalyticsByDefault: true,
        reasons: [
          {
            code: "sender-authentication-failed",
            signal: "concerning",
            detail: "Trusted sender authentication failed.",
          },
        ],
      },
    };

    const included = projectAuthenticityViewFromEvidence(current, {
      ...baseEvidence,
      authenticity: {
        ...baseEvidence.authenticity,
        override: override("include", "pending"),
      },
    });
    expect(included).toMatchObject({
      label: "20 of 100",
      provenanceAvailable: false,
      effectiveDisposition: "include",
      override: { decision: "include", replayState: "pending" },
    });

    const excluded = projectAuthenticityViewFromEvidence(included, {
      ...baseEvidence,
      authenticity: {
        ...baseEvidence.authenticity,
        override: override("exclude", "not-required"),
      },
    });
    expect(excluded).toMatchObject({
      effectiveDisposition: "exclude",
      override: { decision: "exclude", replayState: "not-required" },
    });

    const cleared = projectAuthenticityViewFromEvidence(excluded, {
      ...baseEvidence,
      authenticity: { ...baseEvidence.authenticity, override: null },
    });
    expect(cleared).toMatchObject({
      effectiveDisposition: "exclude",
      override: null,
    });
  });

  it("submits authenticated override decisions with an exact request shape", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            status: "ok",
            data: { evidence: { reportId: 12 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(
      submitReportAuthenticityOverride(12, "include", "Reviewed stored evidence.", request),
    ).resolves.toEqual({ reportId: 12 });
    expect(request).toHaveBeenCalledWith("/api/v1/reports/12/authenticity-override", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        decision: "include",
        reason: "Reviewed stored evidence.",
      }),
    });

    await submitReportAuthenticityOverride(12, "clear", "", request);
    expect(request).toHaveBeenLastCalledWith("/api/v1/reports/12/authenticity-override", {
      method: "DELETE",
    });
  });

  it("reports malformed override response JSON without exposing parser details", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response("{not-json", {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(
      submitReportAuthenticityOverride(12, "exclude", "Reviewed stored evidence.", request),
    ).rejects.toThrow("The authenticity override response was invalid (502).");
  });

  it("rejects a successful override envelope with null evidence", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(JSON.stringify({ status: "ok", data: { evidence: null } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(
      submitReportAuthenticityOverride(12, "include", "Reviewed stored evidence.", request),
    ).rejects.toThrow("authenticity override request failed with 200");
  });

  it("renders the TrustHeader header, live stats, named tabs, and queued import acceptance", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.com",
        filters: { policyDomain: "example.com" },
        reports: [],
        failureReports: [],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [
          {
            id: "one",
            fileName: "report.xml",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml",
              detectedFormat: "dmarc-aggregate",
              rawSize: 42,
              sha256: "a".repeat(64),
              queued: true,
              rejectedReason: null,
            },
          },
        ],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain("<h1>Reports</h1>");
    expect(markup).toContain(
      "Ingested reports, count-weighted alignment, and anything still waiting on triage, for example.com.",
    );
    expect(markup).toContain("Reports shown");
    expect(markup).toContain("Records processed");
    expect(markup).toContain("Unresolved payloads");
    expect(markup).toContain("Failure reports shown");
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain("Ingested reports");
    expect(markup).toContain("Alignment &amp; volume");
    expect(markup).toContain("Needs triage");
    expect(markup).toContain("Queued for parsing");
    expect(markup).not.toContain("Successfully parsed");
    expect(markup).toContain('id="reports-panel"');
    expect(markup).toContain('aria-labelledby="reports-tab"');
    expect(markup).toContain('data-panel="report-import"');
    expect(markup).toContain('data-panel="ingested-reports"');
    expect(markup).toContain('data-panel="triage-items"');
  });

  it("derives every stat from the supplied report and triage data", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.com",
        filters: { policyDomain: "example.com" },
        reports: [reportForStats("dmarc-aggregate", 12, 1), reportForStats("dmarc-failure", 3, 2)],
        failureReports: [failureReportForStats()],
        failureReportPrivacy,
        triageItems: [{ id: 1 }, { id: 2 }],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain('data-stat="ingested"');
    expect(markup).toContain('data-stat="records"');
    expect(markup).toContain('data-stat="unresolved"');
    expect(markup).toContain('data-stat="failures"');
    expect(markup.match(/class="stat-card-value">2<\/p>/gu)).toHaveLength(2);
    expect(markup).toContain('class="stat-card-value">15</p>');
    expect(markup).toContain('class="stat-card-value">1</p>');
    expect(markup).not.toContain("187");
    expect(markup).not.toContain("28,109");
  });

  it("counts every report in the visible filtered page", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.com",
        filters: { policyDomain: "example.com" },
        reports: [
          reportForStats("dmarc-aggregate", 12, 1, "2026-08-19T12:00:00.000Z"),
          reportForStats("dmarc-aggregate", 20, 2, "2026-07-01T12:00:00.000Z"),
        ],
        failureReports: [
          failureReportForStats("2026-08-19T12:00:00.000Z"),
          failureReportForStats("2026-07-01T12:00:00.000Z"),
        ],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toMatch(/data-stat="ingested"[^]*?class="stat-card-value">2<\/p>/u);
    expect(markup).toMatch(/data-stat="failures"[^]*?class="stat-card-value">2<\/p>/u);
  });

  it("builds raw download links from the tenant-scoped report ID route", () => {
    const markup = renderToStaticMarkup(createElement(RawDownloadLink, { reportId: 12 }));

    expect(markup).toContain('href="/api/v1/reports/12/raw"');
    expect(markup).not.toContain("raw/dmarc-aggregate");
  });
});

function reportForStats(reportType, recordCount, id, receivedAt = "2026-08-19T12:00:00.000Z") {
  return {
    id,
    reportType,
    policyDomain: "example.com",
    reporterName: "Example receiver",
    periodStart: 1_700_000_000,
    periodEnd: 1_700_086_400,
    receivedAt,
    recordCount,
    warnings: { state: "none", items: [] },
    authenticity: {
      state: "high",
      label: "High",
      detail: "Authenticated report",
    },
    archive: {
      state: "unavailable",
      objectKey: null,
      downloadHref: null,
      detail: "Archive unavailable",
    },
  };
}

function failureReportForStats(receivedAt = "2026-08-19T12:00:00.000Z") {
  const discarded = {
    state: "redacted",
    retainedValue: null,
    reason: "Discarded on receipt.",
  };
  return {
    id: 1,
    title: "192.0.2.3",
    receivedAt,
    authFailure: ["dmarc"],
    originalMailFrom: discarded,
    originalRecipient: discarded,
    messageBody: discarded,
    subject: discarded,
    unnamedHeaders: discarded,
    aggregateCorrelation: {
      state: "not-found",
      detail: "No aggregate correlation was found.",
    },
  };
}

function override(decision, replayState) {
  return {
    decision,
    reason: "Reviewed stored evidence.",
    actor: "operator@example.invalid",
    at: "2026-08-20T00:01:00.000Z",
    replayState,
  };
}
