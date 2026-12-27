import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildAlignmentBreakdown,
  projectFailureReport,
} from "../../../src/features/reports/projections.ts";
import {
  AlignmentBreakdownView,
  FailureReportsView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from "../../../src/features/reports/views.js";

describe("reports feature views", () => {
  it("labels accepted uploads as queued for parsing and keeps outcomes per file", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "example.invalid",
        busy: false,
        outcomes: [
          {
            id: "first",
            fileName: "first.xml",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/dmarc-aggregate/2026-08-19/01K00000000000000000000000.xml",
              detectedFormat: "dmarc-aggregate",
              rawSize: 123,
              sha256: "a".repeat(64),
              queued: true,
              rejectedReason: null,
            },
          },
          {
            id: "second",
            fileName: "second.zip",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000001.zip",
              detectedFormat: "unknown",
              rawSize: 456,
              sha256: "b".repeat(64),
              queued: false,
              rejectedReason: "The archived report could not be queued.",
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(markup).toContain("Select report files");
    expect(markup).toContain("Drop report files here");
    expect(markup).toContain("first.xml");
    expect(markup).toContain("Queued for parsing");
    expect(markup).not.toContain("Successfully parsed");
    expect(markup).toContain("second.zip");
    expect(markup).toContain("Stored, but not queued");
    expect(markup).toContain("The archived report could not be queued.");
  });

  it("shows a file-specific rejection without presenting it as an import outcome", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "example.invalid",
        busy: false,
        outcomes: [
          {
            id: "bad",
            fileName: "unsupported.txt",
            state: "rejected",
            reason: "Choose a supported report file type.",
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(markup).toContain("unsupported.txt");
    expect(markup).toContain("Rejected");
    expect(markup).toContain("Choose a supported report file type.");
  });

  it("uses honest pending wording instead of misstating report type before parsing finishes", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "example.invalid",
        busy: false,
        outcomes: [
          {
            id: "gz-queued",
            fileName: "report.xml.gz",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000002.gz",
              detectedFormat: "unknown",
              rawSize: 512,
              sha256: "d".repeat(64),
              queued: true,
              rejectedReason: null,
              selectedPolicyDomain: "example.invalid",
              parseStatus: "pending",
              statusDetail:
                "Queued for parsing. Report type and policy domain are not yet known until parsing finishes.",
            },
            parseResult: { status: "pending" },
          },
          {
            id: "xml-queued",
            fileName: "report.xml",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/dmarc-aggregate/2026-08-19/01K00000000000000000000003.xml",
              detectedFormat: "dmarc-aggregate",
              rawSize: 256,
              sha256: "e".repeat(64),
              queued: true,
              rejectedReason: null,
              selectedPolicyDomain: "example.invalid",
              parseStatus: "pending",
              statusDetail:
                "Queued for parsing. Report type and policy domain are not yet known until parsing finishes.",
            },
            parseResult: { status: "pending" },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(markup).not.toContain("Detected report type");
    expect(markup).not.toContain("<dd>unknown</dd>");
    expect(markup).toContain("Not yet known (pending parse)");
    expect(markup).toContain("Pending parse (pre-parse hint: dmarc-aggregate)");
    expect(markup).toContain("Report type and policy domain are not yet known");
  });

  it("surfaces a visible domain-mismatch outcome when the parsed domain differs from the selected domain", () => {
    const storedMismatch = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "selected.example.invalid",
        busy: false,
        outcomes: [
          {
            id: "stored-other",
            fileName: "other-domain.xml.gz",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000004.gz",
              detectedFormat: "unknown",
              rawSize: 512,
              sha256: "f".repeat(64),
              queued: true,
              rejectedReason: null,
            },
            parseResult: {
              status: "resolved",
              importStatus: {
                objectKey: "raw/unknown/2026-08-19/01K00000000000000000000004.gz",
                state: "stored",
                reports: [
                  {
                    id: 91,
                    reportType: "dmarc-aggregate",
                    policyDomain: "other.example.invalid",
                    reporterName: "Example Reporter",
                    receivedAt: "2026-08-19T12:00:05.000Z",
                    recordCount: 4,
                  },
                ],
                triageItems: [],
                receipt: null,
              },
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(storedMismatch).toContain('data-import-domain-mismatch="true"');
    expect(storedMismatch).toContain("other.example.invalid");
    expect(storedMismatch).toContain("selected.example.invalid");
    expect(storedMismatch).toContain("dmarc-aggregate");
    expect(storedMismatch).toContain('href="/reports?policyDomain=other.example.invalid"');

    const unmonitoredMismatch = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "selected.example.invalid",
        busy: false,
        outcomes: [
          {
            id: "triage-unmonitored",
            fileName: "unmonitored.xml.gz",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000005.gz",
              detectedFormat: "unknown",
              rawSize: 512,
              sha256: "1".repeat(64),
              queued: true,
              rejectedReason: null,
            },
            parseResult: {
              status: "resolved",
              importStatus: {
                objectKey: "raw/unknown/2026-08-19/01K00000000000000000000005.gz",
                state: "triage",
                reports: [],
                triageItems: [
                  {
                    id: 14,
                    kind: "unmonitored",
                    policyDomain: "unmonitored.example.invalid",
                    reportTypeHint: "unknown",
                    detectedReportType: "tlsrpt",
                    errorCode: "unmonitored-domain",
                    errorDetail: "policy domain unmonitored.example.invalid is not monitored",
                    reprocessStatus: "pending",
                  },
                ],
                receipt: null,
              },
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(unmonitoredMismatch).toContain('data-import-domain-mismatch="true"');
    expect(unmonitoredMismatch).toContain("unmonitored.example.invalid");
    expect(unmonitoredMismatch).toContain("selected.example.invalid");
    expect(unmonitoredMismatch).toContain("tlsrpt");
    expect(unmonitoredMismatch).toContain("unmonitored triage");
  });

  it("includes duplicate children in mixed stored-payload mismatch detection and summary", () => {
    const mixedDuplicateMismatch = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "selected.example.invalid",
        busy: false,
        outcomes: [
          {
            id: "mixed-stored-duplicate",
            fileName: "bundle.zip",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000006.zip",
              detectedFormat: "unknown",
              rawSize: 1024,
              sha256: "2".repeat(64),
              queued: true,
              rejectedReason: null,
            },
            parseResult: {
              status: "resolved",
              importStatus: {
                objectKey: "raw/unknown/2026-08-19/01K00000000000000000000006.zip",
                state: "stored",
                reports: [
                  {
                    id: 92,
                    reportType: "dmarc-aggregate",
                    policyDomain: "selected.example.invalid",
                    reporterName: "Example Reporter",
                    receivedAt: "2026-08-19T12:00:05.000Z",
                    recordCount: 4,
                  },
                ],
                triageItems: [
                  {
                    id: 15,
                    kind: "duplicate",
                    policyDomain: "other.example.invalid",
                    reportTypeHint: "unknown",
                    detectedReportType: "tlsrpt",
                    errorCode: "duplicate-report",
                    errorDetail:
                      "The report content was already stored; this raw receipt remains referenced for expiry.",
                    reprocessStatus: "resolved",
                  },
                ],
                receipt: {
                  receivedAt: "2026-08-19T12:00:00.000Z",
                  parsedAt: "2026-08-19T12:00:05.000Z",
                  completedAt: "2026-08-19T12:00:05.000Z",
                  externalDependencyFailedAt: null,
                  deadLetteredAt: null,
                },
              },
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(mixedDuplicateMismatch).toContain('data-import-domain-mismatch="true"');
    expect(mixedDuplicateMismatch).toContain("Domain mismatch.");
    expect(mixedDuplicateMismatch).toContain("selected.example.invalid");
    expect(mixedDuplicateMismatch).toContain("other.example.invalid");
    expect(mixedDuplicateMismatch).toContain("dmarc-aggregate, tlsrpt");
    expect(mixedDuplicateMismatch).toContain(
      "Additional duplicate payload items already stored: tlsrpt for other.example.invalid.",
    );
    expect(mixedDuplicateMismatch).toContain('href="/reports?policyDomain=other.example.invalid"');
    expect(mixedDuplicateMismatch).not.toContain("Parsed and stored.");

    const mixedSameDomainDuplicate = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "selected.example.invalid",
        busy: false,
        outcomes: [
          {
            id: "mixed-same-domain-duplicate",
            fileName: "same-domain-bundle.zip",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000007.zip",
              detectedFormat: "unknown",
              rawSize: 1024,
              sha256: "3".repeat(64),
              queued: true,
              rejectedReason: null,
            },
            parseResult: {
              status: "resolved",
              importStatus: {
                objectKey: "raw/unknown/2026-08-19/01K00000000000000000000007.zip",
                state: "stored",
                reports: [
                  {
                    id: 93,
                    reportType: "dmarc-aggregate",
                    policyDomain: "selected.example.invalid",
                    reporterName: "Example Reporter",
                    receivedAt: "2026-08-19T12:00:05.000Z",
                    recordCount: 4,
                  },
                ],
                triageItems: [
                  {
                    id: 16,
                    kind: "duplicate",
                    policyDomain: "selected.example.invalid",
                    reportTypeHint: "unknown",
                    detectedReportType: "dmarc-aggregate",
                    errorCode: "duplicate-report",
                    errorDetail:
                      "The report content was already stored; this raw receipt remains referenced for expiry.",
                    reprocessStatus: "resolved",
                  },
                ],
                receipt: {
                  receivedAt: "2026-08-19T12:00:00.000Z",
                  parsedAt: "2026-08-19T12:00:05.000Z",
                  completedAt: "2026-08-19T12:00:05.000Z",
                  externalDependencyFailedAt: null,
                  deadLetteredAt: null,
                },
              },
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(mixedSameDomainDuplicate).not.toContain('data-import-domain-mismatch="true"');
    expect(mixedSameDomainDuplicate).toContain("Parsed and stored.");
    expect(mixedSameDomainDuplicate).toContain(
      "Additional duplicate payload items already stored: dmarc-aggregate for selected.example.invalid.",
    );
  });

  it("prioritizes unresolved failures ahead of resolved duplicates in triage and summarizes remaining items", () => {
    const duplicateBeforeMalformed = renderToStaticMarkup(
      createElement(ReportImportView, {
        policyDomain: "selected.example.invalid",
        busy: false,
        outcomes: [
          {
            id: "triage-dup-then-malformed",
            fileName: "dup-and-bad.zip",
            state: "complete",
            outcome: {
              source: "operator-upload",
              objectKey: "raw/unknown/2026-08-19/01K00000000000000000000008.zip",
              detectedFormat: "unknown",
              rawSize: 1024,
              sha256: "4".repeat(64),
              queued: true,
              rejectedReason: null,
            },
            parseResult: {
              status: "resolved",
              importStatus: {
                objectKey: "raw/unknown/2026-08-19/01K00000000000000000000008.zip",
                state: "triage",
                reports: [],
                triageItems: [
                  {
                    id: 21,
                    kind: "duplicate",
                    policyDomain: "selected.example.invalid",
                    reportTypeHint: "unknown",
                    detectedReportType: "dmarc-aggregate",
                    errorCode: "duplicate-report",
                    errorDetail:
                      "The report content was already stored; this raw receipt remains referenced for expiry.",
                    reprocessStatus: "resolved",
                  },
                  {
                    id: 22,
                    kind: "malformed",
                    policyDomain: null,
                    reportTypeHint: "unknown",
                    detectedReportType: "dmarc-aggregate",
                    errorCode: "aggregate-parse-failed",
                    errorDetail: "missing required feedback metadata",
                    reprocessStatus: "pending",
                  },
                  {
                    id: 23,
                    kind: "unsupported",
                    policyDomain: null,
                    reportTypeHint: "unknown",
                    detectedReportType: "unknown",
                    errorCode: "parser-unavailable",
                    errorDetail: "the detected report type has no storage parser yet",
                    reprocessStatus: "pending",
                  },
                ],
                receipt: {
                  receivedAt: "2026-08-19T12:00:00.000Z",
                  parsedAt: null,
                  completedAt: null,
                  externalDependencyFailedAt: null,
                  deadLetteredAt: "2026-08-19T12:00:05.000Z",
                },
              },
            },
          },
        ],
        onFiles: () => {},
      }),
    );

    expect(duplicateBeforeMalformed).toContain("Recorded in triage (malformed).");
    expect(duplicateBeforeMalformed).toContain("aggregate-parse-failed");
    expect(duplicateBeforeMalformed).toContain("missing required feedback metadata");
    expect(duplicateBeforeMalformed).toContain(
      "malformed (aggregate-parse-failed): missing required feedback metadata",
    );
    expect(duplicateBeforeMalformed).toContain(
      "Additional payload items in triage: unsupported (parser-unavailable).",
    );
    expect(duplicateBeforeMalformed).toContain(
      "Additional duplicate payload items already stored: dmarc-aggregate for selected.example.invalid.",
    );
    expect(duplicateBeforeMalformed).not.toContain("Recorded in triage (duplicate).");
  });

  it("renders a bounded source ranking with pass/fail segmentation and drilldown links", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceVolumeView, {
        projection: {
          rows: [
            {
              sourceIp: "192.0.2.10",
              providerName: "Example sender",
              totalMessages: 96,
              passMessages: 80,
              failMessages: 10,
              unknownMessages: 6,
              alignedPassRate: 88.888,
              sourceHref: "/sources/192.0.2.10",
            },
          ],
          longTail: {
            sourceCount: 48,
            totalMessages: 14,
            passMessages: 3,
            failMessages: 9,
            unknownMessages: 2,
          },
        },
      }),
    );

    expect(markup).toContain("Top sending sources");
    expect(markup).toContain('href="/sources/192.0.2.10"');
    expect(markup).toContain("80 aligned pass");
    expect(markup).toContain("10 aligned fail");
    expect(markup).toContain("6 unknown");
    expect(markup).toContain("2 unknown");
    expect(markup).toContain("48 additional sources");
  });

  it("discloses report inclusion origins in source volume", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceVolumeView, {
        projection: {
          rows: [
            {
              sourceIp: "192.0.2.10",
              providerName: null,
              totalMessages: 12,
              passMessages: 12,
              failMessages: 0,
              unknownMessages: 0,
              alignedPassRate: 100,
              sourceHref: null,
              authenticityOrigins: {
                authenticallyIncluded: 10,
                operatorIncluded: 2,
                unassessed: 0,
              },
            },
          ],
          longTail: {
            sourceCount: 1,
            totalMessages: 4,
            passMessages: 0,
            failMessages: 4,
            unknownMessages: 0,
            authenticityOrigins: {
              authenticallyIncluded: 0,
              operatorIncluded: 0,
              unassessed: 4,
            },
          },
        },
      }),
    );

    expect(markup).toContain("Report inclusion origin");
    expect(markup).toContain("Authentically included");
    expect(markup).toContain("Operator included");
    expect(markup).toContain("Unassessed");
    expect(markup).toContain("Operator-included reports were admitted after operator review");
    expect(markup).toContain("does not make the receipt authentic");
    expect(markup).toContain("Authentically included: 10; Operator included: 2; Unassessed: 0");
    expect(markup).toContain("Authentically included: 0; Operator included: 0; Unassessed: 4");
  });

  it("puts raw authentication beside evaluated alignment and explains OR logic", () => {
    const projection = buildAlignmentBreakdown([
      {
        id: 7,
        sourceIp: "192.0.2.7",
        count: 15,
        headerFrom: "example.invalid",
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        rawDkim: [
          {
            domain: "signing.example.invalid",
            selector: "selector",
            result: "pass",
            humanResult: null,
          },
        ],
        rawSpf: [
          {
            domain: "forwarder.invalid",
            scope: "mfrom",
            result: "pass",
          },
        ],
      },
    ]);
    const markup = renderToStaticMarkup(createElement(AlignmentBreakdownView, { projection }));

    expect(markup).toContain("Raw authentication results");
    expect(markup).toContain("Evaluated alignment");
    expect(markup).toContain("DMARC still passes");
    expect(markup).toContain("common after forwarding");
    expect(markup).toContain("signing.example.invalid");
  });

  it("names the keyboard-scrollable alignment table region", () => {
    const markup = renderToStaticMarkup(
      createElement(AlignmentBreakdownView, { projection: buildAlignmentBreakdown([]) }),
    );

    expect(markup).toMatch(
      /<div(?=[^>]*role="region")(?=[^>]*aria-label="Scrollable alignment table")(?=[^>]*tabindex="0")[^>]*><table><caption>Count-weighted alignment combinations<\/caption>/u,
    );
  });

  it("renders unknown alignment as excluded rather than failed", () => {
    const projection = buildAlignmentBreakdown([
      {
        id: 8,
        sourceIp: "192.0.2.8",
        count: 9,
        headerFrom: "example.invalid",
        dkimEvaluated: "future-value",
        spfEvaluated: "fail",
        rawDkim: [],
        rawSpf: [],
      },
    ]);
    const markup = renderToStaticMarkup(createElement(AlignmentBreakdownView, { projection }));

    expect(markup).toContain("Unknown");
    expect(markup).toContain("Excluded");
    expect(markup).not.toContain("9 messages passed DMARC");
  });

  it("shows the inclusion origin for each alignment observation", () => {
    const projection = buildAlignmentBreakdown([
      {
        id: 9,
        sourceIp: "192.0.2.9",
        count: 3,
        headerFrom: "example.invalid",
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        rawDkim: [],
        rawSpf: [],
        inclusionOrigin: "operator-included",
      },
    ]);
    const markup = renderToStaticMarkup(createElement(AlignmentBreakdownView, { projection }));

    expect(markup).toContain("Report inclusion origin");
    expect(markup).toContain("Operator included");
    expect(markup).toContain("3 messages");
  });

  it("surfaces report warnings, authenticity unknowns, unavailable downloads and triage", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports: [
          {
            id: 12,
            reportType: "dmarc-aggregate",
            policyDomain: "example.invalid",
            reporterName: "Example receiver",
            periodStart: 1_787_011_200,
            periodEnd: 1_787_097_600,
            receivedAt: "2026-08-18T00:00:00.000Z",
            recordCount: 2,
            warnings: {
              state: "recorded",
              items: [
                {
                  code: "missing-selector",
                  message: "A DKIM selector was not supplied.",
                  path: "auth_results.dkim[0].selector",
                },
              ],
            },
            authenticity: {
              state: "unknown",
              label: "Not recorded",
              detail: "No persisted authenticity result is available.",
            },
            archive: {
              state: "unavailable",
              objectKey: null,
              downloadHref: null,
              detail: "No authenticated download route is mounted.",
            },
          },
        ],
        triageItems: [
          {
            id: 4,
            reportTypeHint: "unknown",
            detectedReportType: null,
            kind: "unknown",
            receivedAt: "2026-08-18T01:00:00.000Z",
            errorCode: "unrecognised-format",
            errorDetail: "No supported report was found.",
            reprocessStatus: "pending",
          },
        ],
      }),
    );

    expect(markup).toContain("Filter reports");
    expect(markup).toContain("missing-selector");
    expect(markup).toContain("Authenticity confidence: Not recorded");
    expect(markup).toContain("Original download unavailable");
    expect(markup).toContain("Unknown and unparsed payloads");
    expect(markup).toContain("unrecognised-format");
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Scrollable report table"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain("Ingested reports, newest first");
    expect(markup).toContain('aria-label="Payloads needing triage"');
    expect(markup).toContain("Unknown format");
  });

  it("mounts receipt evidence review beside each report archive action", () => {
    const onReviewEvidence = vi.fn();
    const properties = {
      filters: {},
      reports: [
        {
          id: 12,
          reportType: "dmarc-aggregate",
          policyDomain: "example.invalid",
          reporterName: "Example receiver",
          periodStart: 1_787_011_200,
          periodEnd: 1_787_097_600,
          receivedAt: "2026-08-18T00:00:00.000Z",
          recordCount: 2,
          warnings: { state: "none", items: [] },
          authenticity: {
            state: "unknown",
            label: "Not recorded",
            detail: "No persisted authenticity result is available.",
          },
          archive: {
            state: "unavailable",
            objectKey: null,
            downloadHref: null,
            detail: "No authenticated download route is mounted.",
          },
        },
      ],
      triageItems: [],
      onReviewEvidence,
      reviewingEvidenceReportId: 12,
    };
    const markup = renderToStaticMarkup(createElement(ReportBrowserView, properties));
    const button = findElement(
      ReportBrowserView(properties),
      (element) =>
        element.type === "button" && element.props.children === "Review receipt evidence",
    );

    button.props.onClick({ currentTarget: "trigger" });
    expect(markup).toContain("Review receipt evidence");
    expect(markup).toContain('aria-controls="report-evidence-detail"');
    expect(markup).toContain('aria-expanded="true"');
    expect(onReviewEvidence).toHaveBeenCalledWith(expect.objectContaining({ id: 12 }), "trigger");
  });

  it("shows ordered authenticity reasons, override controls, replay states, and the append-only limitation", () => {
    const reports = ["pending", "completed", "failed"].map((replayState, index) => ({
      id: 30 + index,
      reportType: "dmarc-aggregate",
      policyDomain: "example.invalid",
      reporterName: "Example receiver",
      periodStart: 1_787_011_200,
      periodEnd: 1_787_097_600,
      receivedAt: "2026-08-18T00:00:00.000Z",
      recordCount: 2,
      warnings: { state: "none", items: [] },
      authenticity: {
        state: "low",
        label: "20 of 100",
        detail: "Confidence is limited, not proof of forgery.",
        evidenceRecorded: true,
        provenanceAvailable: false,
        excludedFromAnalyticsByDefault: true,
        effectiveDisposition: "include",
        reasons: [
          {
            code: "sender-authentication-failed",
            signal: "concerning",
            detail: "Trusted sender authentication failed.",
          },
          {
            code: "reporter-domain-matched",
            signal: "supporting",
            detail: "The reporter domain matched.",
          },
        ],
        override: {
          decision: "include",
          reason: "Reviewed by an operator.",
          actor: "operator@example.invalid",
          at: "2026-08-20T00:00:00.000Z",
          replayState,
        },
      },
      archive: {
        state: "available",
        objectKey: `raw/${String(index)}.xml`,
        downloadHref: `/api/v1/reports/${String(30 + index)}/raw`,
        detail: "Available.",
      },
    }));
    const markup = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports,
        triageItems: [],
        onAuthenticityOverride: () => {},
      }),
    );

    expect(markup.indexOf("Trusted sender authentication failed.")).toBeLessThan(
      markup.indexOf("The reporter domain matched."),
    );
    expect(markup).toContain("Trusted receipt provenance unavailable");
    expect(markup).toContain("Replay pending");
    expect(markup).toContain("Replay completed");
    expect(markup).toContain("Replay failed");
    expect(markup).toContain("Include in future analytics");
    expect(markup).toContain("Exclude from future analytics");
    expect(markup).toContain("Clear override");
    expect(markup).toContain("Analytics Engine is append-only");
  });

  it("offers reprocess only for a mounted archive key and renders its ImportOutcome", () => {
    const report = {
      id: 12,
      reportType: "dmarc-aggregate",
      policyDomain: "example.invalid",
      reporterName: "Example receiver",
      periodStart: 1_787_011_200,
      periodEnd: 1_787_097_600,
      receivedAt: "2026-08-18T00:00:00.000Z",
      recordCount: 2,
      warnings: { state: "none", items: [] },
      authenticity: {
        state: "unknown",
        label: "Not recorded",
        detail: "No persisted authenticity result is available.",
      },
      archive: {
        state: "available",
        objectKey: "raw/dmarc-aggregate/2026-08-18/01K00000000000000000000000.xml",
        downloadHref: "/api/v1/reports/12/archive",
        detail: "Archived bytes are available.",
      },
    };
    const withoutCallback = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports: [report],
        triageItems: [],
      }),
    );
    const withCallback = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports: [report],
        triageItems: [],
        onReprocess: () => {},
        reprocessResults: {
          12: {
            state: "complete",
            outcome: {
              source: "archive-reprocess",
              objectKey: report.archive.objectKey,
              detectedFormat: "dmarc-aggregate",
              rawSize: 123,
              sha256: "c".repeat(64),
              queued: true,
              rejectedReason: null,
            },
          },
        },
      }),
    );
    const withoutObjectKey = renderToStaticMarkup(
      createElement(ReportBrowserView, {
        filters: {},
        reports: [
          {
            ...report,
            archive: {
              state: "retention-expired",
              objectKey: null,
              downloadHref: null,
              detail: "Retention expired for this window",
            },
          },
        ],
        triageItems: [],
        onReprocess: () => {},
      }),
    );

    expect(withoutCallback).not.toContain("Reprocess archived report");
    expect(withCallback).toContain("Reprocess archived report");
    expect(withCallback).toContain("Queued for parsing");
    expect(withCallback).toContain("archive-reprocess");
    expect(withoutObjectKey).not.toContain("Reprocess archived report");
    expect(withoutObjectKey).toContain("Retention expired for this window");
  });

  it("shows re-import guidance instead of a dead reprocess button for unindexed triage items", () => {
    const objectKey = "raw/unknown/2026-08-18/synthetic.eml";
    const onReprocess = vi.fn();
    const properties = {
      filters: {},
      reports: [],
      triageItems: [
        {
          id: 4,
          objectKey,
          reportTypeHint: "unknown",
          detectedReportType: null,
          kind: "unknown",
          receivedAt: "2026-08-18T01:00:00.000Z",
          errorCode: "unrecognised-format",
          errorDetail: "No supported report was found.",
          reprocessStatus: "pending",
        },
      ],
      onReprocess,
      reprocessResults: {},
    };
    const markup = renderToStaticMarkup(createElement(ReportBrowserView, properties));
    const button = findElement(
      ReportBrowserView(properties),
      (element) =>
        element.type === "button" && element.props.children === "Reprocess retained payload",
    );

    expect(button).toBeNull();
    expect(markup).not.toContain("Reprocess retained payload");
    expect(markup).toContain("Unindexed triage payloads cannot be reprocessed by report ID");
    expect(onReprocess).not.toHaveBeenCalled();
  });

  it("explains low failure-report volume and labels redaction explicitly", () => {
    const emptyMarkup = renderToStaticMarkup(createElement(FailureReportsView, { reports: [] }));
    expect(emptyMarkup).toContain("Most major providers do not send");

    const report = projectFailureReport({
      id: 3,
      receivedAt: "2026-08-18T02:00:00.000Z",
      feedbackType: "auth-failure",
      sourceIp: "192.0.2.3",
      authFailure: ["dmarc"],
      identityAlignment: "dkim",
      deliveryResult: "delivered",
      reportedDomain: "example.invalid",
      arrivalDate: "2026-08-18T01:59:00.000Z",
      originalEnvelopeId: null,
      originalMailFromDomain: "sender.example.invalid",
      originalRcptToDomain: "recipient.example.invalid",
      dkimDomain: "example.invalid",
      dkimSelector: "selector-a",
      dkimIdentityDomain: "example.invalid",
      spfDns: "pass",
      schemaGeneration: "rfc9991",
      aggregateCorrelation: {
        state: "matched",
        reportId: 14,
        sourceIp: "192.0.2.3",
        messageCount: 11,
      },
    });
    const markup = renderToStaticMarkup(createElement(FailureReportsView, { reports: [report] }));

    expect(markup).toContain("Redacted");
    expect(markup).toContain("retained domain recipient.example.invalid");
    expect(markup).toContain("Message content was discarded on receipt");
    expect(markup).toContain("Matched aggregate report 14");
  });

  it("omits the failure-reason separator when a legacy report has no reasons", () => {
    const report = projectFailureReport({
      id: 4,
      receivedAt: "2026-08-18T02:00:00.000Z",
      feedbackType: "auth-failure",
      sourceIp: "192.0.2.4",
      authFailure: [],
      identityAlignment: null,
      deliveryResult: null,
      reportedDomain: "example.invalid",
      arrivalDate: null,
      originalEnvelopeId: null,
      originalMailFromDomain: null,
      originalRcptToDomain: null,
      dkimDomain: null,
      dkimSelector: null,
      dkimIdentityDomain: null,
      spfDns: null,
      schemaGeneration: "rfc9991",
      aggregateCorrelation: {
        state: "not-found",
        detail: "No aggregate report matched this source and domain.",
      },
    });

    const markup = renderToStaticMarkup(createElement(FailureReportsView, { reports: [report] }));

    expect(markup).toContain('<h3 id="failure-report-4">192.0.2.4</h3>');
    expect(markup).not.toContain("192.0.2.4 ·");
  });
});

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match !== null) return match;
    }
    return null;
  }
  if (node === null || typeof node !== "object") return null;
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}
