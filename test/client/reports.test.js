import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssessmentSurfaceGuidance } from "../../src/client/assessment-surface.jsx";
import {
  ForwardedMailReportTriage,
  reportFilters,
  ReportSurfaceGuidance,
} from "../../src/client/report-surface.jsx";
import { SourceDrilldownPage } from "../../src/client/source-surface.jsx";
import { DomainPicker, DomainSelection } from "../../src/client/surface-shared.jsx";
import { TlsSurfacePage } from "../../src/client/tls-surface.jsx";
import ReportsPage, {
  CompactReportBrowser,
  EvidenceAvailabilityNotice,
  epochSecondsLabel,
  loadReportEvidence,
  loadReportSummary,
  matchesFailureReportPurgeConfirmation,
  projectAuthenticityViewFromEvidence,
  RawDownloadLink,
  ReportEvidenceDetail,
  ReportIndexCoverage,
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
  it("restores the report tab and filters from a source return link", () => {
    const policyDomain = "example.invalid";
    const search = "?policyDomain=example.invalid&reportType=dmarc-aggregate&tab=triage";
    const triage = renderToStaticMarkup(
      createElement(ForwardedMailReportTriage, {
        search,
        alignment: { details: [{ sourceIp: "192.0.2.10", count: 8, bucket: "dkim-only" }] },
        entities: [],
      }),
    );
    const href = triage.match(/href="([^"]+)"/u)?.[1];
    const source = new URL(href, "https://example.invalid");
    expect(source.searchParams.get("returnTo")).toBe(`/reports${search}`);
    const detail = renderToStaticMarkup(
      createElement(SourceDrilldownPage, { pathname: source.pathname, search: source.search }),
    );
    expect(detail).toContain(
      'href="/reports?policyDomain=example.invalid&amp;reportType=dmarc-aggregate&amp;tab=triage"',
    );
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        search,
        policyDomain,
        filters: reportFilters(search, policyDomain),
        reports: [],
        failureReports: [],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
      }),
    );
    expect(markup).toMatch(/<button(?=[^>]*id="triage-tab")(?=[^>]*aria-selected="true")/u);
    expect(markup).toContain('<option value="dmarc-aggregate" selected="">');
  });

  it.each([
    "https://example.invalid/reports",
    "//example.invalid/reports",
    "/\\example.invalid/reports",
    "/search",
  ])("uses the source list for an invalid return address %s", (returnTo) => {
    const detail = renderToStaticMarkup(
      createElement(SourceDrilldownPage, {
        pathname: "/sources/192.0.2.10",
        search: `?${new URLSearchParams({ returnTo })}`,
      }),
    );
    expect(detail).toContain('href="/sources"');
    expect(detail).not.toContain(returnTo);
  });

  it("renders reports as compact rows with shared caveats and collapsed warning detail", () => {
    const report = {
      ...reportForStats("dmarc-aggregate", 12, 1),
      reporterName: null,
      warnings: {
        state: "present",
        items: [
          { code: "missing-field", message: "A field was absent.", path: "feedback" },
          { code: "unknown-value", message: "A value was unknown.", path: null },
        ],
      },
    };
    const markup = renderToStaticMarkup(
      createElement(CompactReportBrowser, {
        filters: { policyDomain: "example.com" },
        reports: [report, { ...report, id: 2, reporterName: "Example receiver" }],
        onReprocess: () => {},
        onReviewEvidence: () => {},
      }),
    );

    expect(markup.match(/Analytics Engine is append-only/gu)).toHaveLength(1);
    expect(markup.match(/Authenticity confidence is an assessment/gu)).toHaveLength(1);
    expect(markup).toContain("Unknown reporter");
    expect(markup).not.toContain("Reporter not supplied");
    expect(markup).toContain("2 parse warnings");
    expect(markup).toContain("<details");
    expect(markup).toContain('data-slot="button"');
    expect(markup.match(/data-v2-status-word="report"/gu)).toHaveLength(2);
    expect(markup).not.toContain("status-pill");
    expect(markup).toContain("High · Archive unavailable");
    expect(markup).not.toMatch(/<summary[^>]*>[^<]*A field was absent/gu);
  });

  it("keeps TLS warnings and exact counts without grading DMARC receipt authenticity", () => {
    const report = {
      ...reportForStats("tlsrpt", 4312, 7),
      warnings: {
        state: "recorded",
        items: [{ code: "missing-field", message: "A field was absent.", path: null }],
      },
      authenticity: { state: "unknown", label: "Not evaluated" },
    };
    const markup = renderToStaticMarkup(
      createElement(CompactReportBrowser, {
        filters: { policyDomain: "example.invalid" },
        reports: [report, { ...report, id: 8, warnings: { state: "none", items: [] } }],
        onReviewEvidence: () => {},
      }),
    );
    expect(markup).toContain("4,312");
    expect(markup).toContain("1 parse warning");
    expect(markup).not.toContain("Not evaluated");
    expect(markup).not.toContain("</svg>Unknown</span>");
    expect(markup.match(/<tr[ >]/gu)).toHaveLength(3); // header and two reports
  });

  it("rolls report evidence into one status word without hiding its component states", () => {
    const base = {
      ...reportForStats("dmarc-aggregate", 12, 1),
      archive: {
        state: "available",
        objectKey: "raw/fixture.xml",
        downloadHref: null,
        detail: "Archived",
      },
    };
    const reports = [
      base,
      {
        ...base,
        id: 2,
        authenticity: { ...base.authenticity, state: "medium", label: "Medium" },
      },
      {
        ...base,
        id: 3,
        authenticity: { ...base.authenticity, state: "low", label: "Low" },
      },
      {
        ...base,
        id: 4,
        authenticity: { ...base.authenticity, state: "unknown", label: "Not evaluated" },
      },
    ];

    const markup = renderToStaticMarkup(
      createElement(CompactReportBrowser, {
        filters: { policyDomain: "example.invalid" },
        reports,
        onReprocess: () => {},
      }),
    );

    expect(markup.match(/data-v2-status-word="report"/gu)).toHaveLength(4);
    expect(markup.match(/data-status="ok"/gu)).toHaveLength(1);
    expect(markup.match(/data-status="warn"/gu)).toHaveLength(1);
    expect(markup.match(/data-status="fail"/gu)).toHaveLength(1);
    expect(markup.match(/data-status="info"/gu)).toHaveLength(1);
    expect(markup).toContain("</svg>Unknown</span>");
    expect(markup).toContain("0 parse warnings · Medium · Archived");
    expect(markup).toContain("0 parse warnings · Not evaluated · Archived");
  });

  it("states unavailable evidence without presenting it as empty", () => {
    expect(
      renderToStaticMarkup(
        createElement(EvidenceAvailabilityNotice, { availability: "retention-expired" }),
      ),
    ).toContain("Retention expired for this window");
    expect(
      renderToStaticMarkup(
        createElement(EvidenceAvailabilityNotice, { availability: "never-received" }),
      ),
    ).toContain("No reports received for this window");
    expect(
      renderToStaticMarkup(
        createElement(EvidenceAvailabilityNotice, { availability: "available" }),
      ),
    ).toBe("");
  });

  it("requires an exact policy-domain confirmation before a bounded failure-report purge", () => {
    expect(matchesFailureReportPurgeConfirmation("example.invalid", "example.invalid")).toBe(true);
    expect(matchesFailureReportPurgeConfirmation("example.invalid", "EXAMPLE.INVALID")).toBe(false);
    expect(matchesFailureReportPurgeConfirmation("example.invalid", " example.invalid ")).toBe(
      false,
    );
    expect(matchesFailureReportPurgeConfirmation("all", "all")).toBe(false);
  });

  it("renders validated report epoch seconds as readable UTC dates", () => {
    expect(epochSecondsLabel(0)).toBe("01 Jan 1970, 00:00 UTC");
    expect(epochSecondsLabel(86_400)).toBe("02 Jan 1970, 00:00 UTC");
  });

  it("offers every tenant-visible domain in the labelled scope selector", () => {
    const markup = renderToStaticMarkup(
      createElement(DomainPicker, {
        surface: "Reports",
        path: "/reports",
        policyDomain: null,
        domains: [{ domain: "first.example.invalid" }, { domain: "second.example.invalid" }],
      }),
    );

    expect(markup).toContain('aria-label="Choose a policy domain for Reports"');
    expect(markup).toContain("<select");
    const selectId = markup.match(/<select id="([^"]+)"/u)?.[1];
    const labelFor = markup.match(/<label[^>]*for="([^"]+)"[^>]*>Policy domain<\/label>/u)?.[1];
    expect(selectId).toBeDefined();
    expect(labelFor).toBe(selectId);
    expect(markup).toContain('value="first.example.invalid"');
    expect(markup).toContain('value="second.example.invalid"');
    expect(markup).toContain("first.example.invalid");
    expect(markup).toContain("second.example.invalid");
    expect(markup).toContain("<form");
    expect(markup).toContain('type="submit"');
    expect(markup).toContain("View this domain");
    expect(markup).toMatch(/<\/select><button[^>]*type="submit"/u);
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

  it("keeps report archive-index recovery scoped to that read", () => {
    const retry = vi.fn();
    const failed = renderToStaticMarkup(
      createElement(ReportIndexCoverage, {
        state: { status: "error", detail: "Archive index unavailable." },
        onRetry: retry,
      }),
    );
    const loading = renderToStaticMarkup(
      createElement(ReportIndexCoverage, { state: { status: "loading" }, onRetry: retry }),
    );
    const ready = renderToStaticMarkup(
      createElement(ReportIndexCoverage, {
        state: {
          status: "ready",
          data: { reports: [{ id: 12 }], nextCursor: null },
        },
        onRetry: retry,
      }),
    );

    expect(failed).toContain("Archive index unavailable.");
    expect(failed).toContain('aria-label="Try again to load report archive index"');
    expect(failed).toContain('type="button"');
    expect(loading).toContain("Loading report archive index");
    expect(ready).toContain("1 newest summaries loaded");
    expect(ready).not.toContain("Try again to load report archive index");
  });

  it("offers the same scoped retry when the archive-index payload is invalid", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportIndexCoverage, {
        state: { status: "ready", data: { reports: null, nextCursor: null } },
        onRetry: () => undefined,
      }),
    );

    expect(markup).toContain("Report archive index response was invalid");
    expect(markup).toContain('aria-label="Try again to load report archive index"');
    expect(markup).not.toContain("newest summaries loaded");
  });

  it("explains how report evidence leads to an operator action", () => {
    const markup = renderToStaticMarkup(createElement(ReportSurfaceGuidance));

    expect(markup).toContain("<details");
    expect(markup).toContain('id="reports-guidance"');
    expect(markup).toContain('aria-controls="reports-guidance-content"');
    expect(markup).toContain("How to use report evidence");
    expect(markup).toContain("find sending sources that need attention");
    expect(markup).toContain("only when they belong to the selected domain");
  });

  it("explains how assessment evidence leads to verification", () => {
    const markup = renderToStaticMarkup(createElement(AssessmentSurfaceGuidance));

    expect(markup).toMatch(/<details\b[^>]*\bid="assessments-guidance"/u);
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
    expect(markup).toContain("All report files shown");
    expect(markup).toContain("DMARC aggregate reports shown");
    expect(markup).toContain("Only DMARC aggregate report rows contribute to alignment");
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

    expect(markup).toContain(">Reports</h1>");
    expect(markup).toContain(
      "Ingested reports, count-weighted alignment, and anything still waiting on triage, for",
    );
    expect(markup).toContain(">example.com</span>.");
    expect(markup).toContain('data-v2-explorer="reports"');
    expect(markup).toContain('data-v2-stat-strip="reports"');
    expect(markup).toContain("All report files shown");
    expect(markup).toContain("DMARC aggregate reports shown");
    expect(markup).toContain("Records processed");
    expect(markup).toContain("Unresolved report items");
    expect(markup).toContain("Rows received before domain-scoped triage recording are excluded");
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

  it("does not describe an empty domain-keyed result as complete triage history", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: { policyDomain: "example.invalid" },
        reports: [],
        failureReports: [],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain("No domain-keyed triage items");
    expect(markup).not.toContain("Nothing to triage");
    expect(markup).toContain("may still exist outside this domain-keyed view");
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
    expect(markup).toContain('data-stat="aggregates"');
    for (const [stat, value] of Object.entries({
      ingested: 2,
      records: 15,
      unresolved: 2,
      failures: 1,
      aggregates: 1,
    })) {
      expect(markup).toMatch(
        new RegExp(`data-stat="${stat}"(?:(?!data-stat=)[\\s\\S])*?>${value}</div>`, "u"),
      );
    }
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

    expect(markup).toMatch(/data-stat="ingested"(?:(?!data-stat=)[\s\S])*?>2<\/div>/u);
    expect(markup).toMatch(/data-stat="failures"(?:(?!data-stat=)[\s\S])*?>2<\/div>/u);
    expect(markup.match(/data-failure-report-source="192\.0\.2\.3"/gu)).toHaveLength(2);
  });

  it("renders a restricted failure-report state with honest count for non-admin users", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: { policyDomain: "example.invalid" },
        reports: [
          reportForStats("dmarc-aggregate", 12, 1),
          reportForStats("dmarc-failure", 1, 2),
          reportForStats("dmarc-failure", 1, 3),
        ],
        failureReports: [],
        failureReportsRestricted: true,
        failureReportCount: 2,
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toMatch(/data-stat="failures"(?:(?!data-stat=)[\s\S])*?>2<\/div>/u);
    expect(markup).toMatch(
      /data-stat="failures"(?:(?!data-stat=)[\s\S])*?>Admin access required<\/div>/u,
    );
    expect(markup).toContain('data-failure-reports-restricted="true"');
    expect(markup).toContain("Failure report details require administrator access");
    expect(markup).toContain("2 failure reports are recorded for this domain.");
    expect(markup).not.toContain("No failure reports received");
    expect(markup).not.toContain("Most major providers do not send DMARC failure reports");
    expect(markup).not.toContain("Open failure report");
    expect(markup).not.toContain("Purge failure reports for this domain");
  });

  it("still shows the restricted state when zero failure reports exist for non-admin users", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: { policyDomain: "example.invalid" },
        reports: [],
        failureReports: [],
        failureReportsRestricted: true,
        failureReportCount: 0,
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toMatch(/data-stat="failures"(?:(?!data-stat=)[\s\S])*?>0<\/div>/u);
    expect(markup).toContain('data-failure-reports-restricted="true"');
    expect(markup).toContain("Failure report details require administrator access");
    expect(markup).toContain("0 failure reports are recorded for this domain.");
    expect(markup).not.toContain("No failure reports received");
  });

  it("keeps the normal empty failure-report state for unrestricted admin views", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: { policyDomain: "example.invalid" },
        reports: [],
        failureReports: [],
        failureReportsRestricted: false,
        failureReportCount: 0,
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
      }),
    );

    expect(markup).toContain("No failure reports received");
    expect(markup).not.toContain('data-failure-reports-restricted="true"');
    expect(markup).not.toContain("Failure report details require administrator access");
  });

  it("builds raw download links from the tenant-scoped report ID route", () => {
    const markup = renderToStaticMarkup(createElement(RawDownloadLink, { reportId: 12 }));

    expect(markup).toContain('href="/api/v1/reports/12/raw"');
    expect(markup).not.toContain("raw/dmarc-aggregate");
  });

  it("loads receipt evidence through the exact tenant-scoped route and strips private metadata", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        new globalThis.Response(
          JSON.stringify({
            status: "ok",
            data: {
              evidence: recordedEvidence({
                objectKey: "raw/private/archive-key.xml",
                authenticity: {
                  ...recordedEvidence().authenticity,
                  envelopeFrom: "private-sender@example.invalid",
                  provenance: {
                    source: "arc-sealed-receipt",
                    sourceEventId: "private-event-id",
                    observedAt: "2026-08-20T00:00:00.000Z",
                  },
                },
              }),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const evidence = await loadReportEvidence(12, request);

    expect(request).toHaveBeenCalledWith("/api/v1/reports/12/evidence", {
      headers: { accept: "application/json" },
    });
    expect(JSON.stringify(evidence)).not.toContain("archive-key");
    expect(JSON.stringify(evidence)).not.toContain("private-sender");
    expect(JSON.stringify(evidence)).not.toContain("private-event-id");
  });

  it("loads and allowlists the canonical report summary through its detail route", async () => {
    const request = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          data: {
            report: {
              id: 12,
              reportType: "dmarc-aggregate",
              policyDomain: "example.invalid",
              periodStart: 1,
              periodEnd: 2,
              receivedAt: "2026-08-20T00:00:00.000Z",
              recordCount: 3,
              privateField: "must not survive",
            },
          },
        }),
      ),
    );

    const summary = await loadReportSummary(12, request);
    expect(request).toHaveBeenCalledWith("/api/v1/reports/12", {
      headers: { accept: "application/json" },
    });
    expect(summary).not.toHaveProperty("privateField");
  });

  it("rejects a non-string report-summary domain with the stable invalid-response error", async () => {
    const request = () =>
      Promise.resolve(
        Response.json({
          status: "ok",
          data: {
            report: {
              id: 12,
              reportType: "dmarc-aggregate",
              policyDomain: null,
              periodStart: 1,
              periodEnd: 2,
              receivedAt: "2026-08-20T00:00:00.000Z",
              recordCount: 3,
            },
          },
        }),
      );

    await expect(loadReportSummary(12, request)).rejects.toThrow(
      "The report summary response was invalid.",
    );
  });

  it("renders recorded receipt identity, warnings, provenance, and reasons without private fields", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportEvidenceDetail, {
        evidenceState: { state: "ready", reportId: 12, evidence: recordedEvidence() },
        onClose: () => {},
      }),
    );

    expect(markup).toContain("Receipt evidence for report 12");
    expect(markup).toContain("Recorded at receipt");
    expect(markup).toContain("dmarc-aggregate");
    expect(markup).toContain("rfc9990");
    expect(markup).toContain("SHA-256");
    expect(markup).toContain("missing-field");
    expect(markup).toContain("arc-sealed-receipt observed");
    expect(markup).toContain("trusted-source");
    expect(markup).not.toContain("raw/synthetic/report.xml");
    expect(markup).not.toContain("sender@example.invalid");
    expect(markup).not.toContain("provenance-event-1");
  });

  it("accepts legacy receipt evidence whose unevaluated authenticity reasons are null", async () => {
    const evidence = recordedEvidence({
      authenticity: {
        ...recordedEvidence().authenticity,
        assessedAt: null,
        provenance: null,
        reasons: null,
      },
    });
    const request = () => Promise.resolve(Response.json({ status: "ok", data: { evidence } }));

    await expect(loadReportEvidence(12, request)).resolves.toMatchObject({
      evidenceRecorded: true,
      authenticity: { assessedAt: null, provenance: null, reasons: [] },
    });
  });

  it("renders pre-capture evidence as unknown rather than an empty receipt", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportEvidenceDetail, {
        evidenceState: {
          state: "ready",
          reportId: 11,
          evidence: {
            evidenceRecorded: false,
            reportId: 11,
            receivedAt: "2026-08-19T00:00:00.000Z",
            detectedFormat: "dmarc-aggregate",
            schemaGeneration: "rfc7489",
            reason: "predates-evidence-capture",
          },
        },
        onClose: () => {},
      }),
    );

    expect(markup).toContain("Not recorded");
    expect(markup).toContain("predates receipt-evidence capture");
    expect(markup).toContain("unknown, not empty");
  });

  it("shows shared reporter and date filter scope on the browser and alignment views and marks reportType list-only", () => {
    const policyDomain = "example.invalid";
    const search =
      "?policyDomain=example.invalid&reporter=Alpha&periodStart=2026-08-01&periodEnd=2026-08-07&reportType=tlsrpt&tab=alignment";
    const markup = renderToStaticMarkup(
      createElement(ReportsPage, {
        search,
        policyDomain,
        filters: reportFilters(search, policyDomain),
        reports: [],
        failureReports: [],
        failureReportPrivacy,
        triageItems: [],
        sourceVolume: { rows: [], longTail: null },
        alignment: emptyAlignment,
        importOutcomes: [],
        importBusy: false,
      }),
    );

    expect(markup).toContain('data-report-filter-scope=""');
    expect(markup).toContain("Report type filters the report list only");
    expect(markup).toContain('data-alignment-scope=""');
    expect(markup).toContain("Alpha");
    expect(markup).toContain("2026-08-01");
    expect(markup).toContain("2026-08-07");
    expect(markup).toContain("No DMARC aggregate report volume matches these filters");
  });
});

function recordedEvidence(overrides = {}) {
  return {
    evidenceRecorded: true,
    reportId: 12,
    objectKey: "raw/synthetic/report.xml",
    receivedAt: "2026-08-20T00:00:00.000Z",
    rawSize: 42,
    sha256: "a".repeat(64),
    detectedFormat: "dmarc-aggregate",
    schemaGeneration: "rfc9990",
    warnings: [{ code: "missing-field", message: "A field was absent.", path: "feedback" }],
    authenticity: {
      envelopeFrom: "sender@example.invalid",
      assessedAt: "2026-08-20T00:00:01.000Z",
      provenance: {
        source: "arc-sealed-receipt",
        sourceEventId: "provenance-event-1",
        observedAt: "2026-08-20T00:00:00.000Z",
      },
      reasons: [
        { code: "trusted-source", signal: "supporting", detail: "Receipt was authenticated." },
      ],
    },
    ...overrides,
  };
}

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
