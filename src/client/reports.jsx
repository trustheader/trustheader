import { navigate, replaceViewParameter } from "./routes.js";
import { StatStrip, StatusWord, Tabs, TabsContent, TabsList, TabsTrigger } from "@m7kni/ui";
import {
  DownloadSimpleIcon,
  FileTextIcon,
  UploadSimpleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { parameter, requestData, useLoad } from "./surface-shared.jsx";
import {
  AlignmentBreakdownView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from "../features/reports/views.js";
import { defaultFetch } from "../shared/fetcher.ts";
import { AlertDialog, closeAlertDialog } from "./alert-dialog.jsx";
import * as PhoneTable from "./phone-table.jsx";
import { formatOperatorTimestamp, Timestamp } from "./presentation.jsx";
import ReportCharts from "./report-charts.jsx";
import { Button, calloutClass } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";

const reportTabs = [
  { id: "reports", label: "Ingested reports" },
  { id: "alignment", label: "Alignment & volume" },
  { id: "triage", label: "Needs triage" },
];

/** @param {React.HTMLAttributes<HTMLElement> & {as?: "section" | "div"}} props */
function Panel({ as: Element = "section", className = "", children, ...props }) {
  return (
    <Element className={`min-w-0 border-y border-border bg-surface ${className}`.trim()} {...props}>
      {children}
    </Element>
  );
}

function Explanation({ id = null, summary, className = "", children }) {
  const generatedId = useId();
  const explanationId = id ?? `explanation-${generatedId}`;
  const contentId = `${explanationId}-content`;
  return (
    <details
      className={`bg-surface px-6 py-3 text-sm text-ink-soft ${className}`.trim()}
      id={explanationId}
    >
      <summary aria-controls={contentId} className="cursor-pointer font-medium text-ink">
        {summary}
      </summary>
      <div className="grid gap-3 pt-3" id={contentId}>
        {children}
      </div>
    </details>
  );
}

function EmptyState({ title, children }) {
  return (
    <section className={calloutClass()} role="status">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-1 text-sm text-ink-soft">{children}</div>
    </section>
  );
}

function ErrorState({ title, action = null, children }) {
  return (
    <section
      className={calloutClass({ tone: "fail", className: "grid grid-cols-[auto_1fr] gap-3" })}
      role="alert"
    >
      <WarningIcon aria-hidden="true" className="mt-0.5 size-4 text-fail" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
        {action === null ? null : <div className="mt-3">{action}</div>}
      </div>
    </section>
  );
}

export default function ReportsPage({
  search = "",
  policyDomain,
  filters,
  reports,
  failureReports,
  failureReportsRestricted = false,
  failureReportCount = undefined,
  failureReportPrivacy,
  triageItems,
  sourceVolume,
  alignment,
  importOutcomes,
  importBusy,
  onImportFiles,
  onReprocess,
  reprocessingReportId = null,
  reprocessResults = {},
  reportIndex = { status: "idle", retry: undefined },
  onRetryReportIndex = undefined,
  archivePage = 1,
  onNextArchivePage = undefined,
  onPreviousArchivePage = undefined,
  evidenceAvailability = "available",
  request = defaultFetch,
}) {
  const requestedTab = parameter(search, "tab");
  const activeTab = reportTabs.find(({ id }) => id === requestedTab)?.id ?? "reports";
  const setActiveTab = (tab) => {
    if (tab !== activeTab) replaceViewParameter("/reports", search, "tab", tab);
  };
  // Keep the charts and their legend selections once the tab has been opened.
  const [hasOpenedAlignment, setHasOpenedAlignment] = useState(activeTab === "alignment");
  useEffect(() => {
    if (activeTab === "alignment") setHasOpenedAlignment(true);
  }, [activeTab]);
  const [authenticityOverrideResults, setAuthenticityOverrideResults] = useState({});
  const [authenticityViews, setAuthenticityViews] = useState({});
  // A new object each time evidence is opened, so opening the same report reads it again.
  const [reviewed, setReviewed] = useState(
    /** @type {{reportId:number,reportType:string}|null} */ (null),
  );
  const reviewedEvidence = useLoad(
    useMemo(
      () =>
        reviewed === null
          ? null
          : async (signal) => {
              const [summary, evidence] = await Promise.all([
                loadReportSummary(reviewed.reportId, request, signal),
                loadReportEvidence(reviewed.reportId, request, signal),
              ]);
              return { summary, evidence };
            },
      [reviewed, request],
    ),
  );
  /** @type {{state:string,reportId?:number,summary?:object,evidence?:{evidenceRecorded:boolean},detail?:string}} */
  const reportEvidenceState = {
    state: reviewedEvidence.status,
    reportId: reviewed?.reportId,
    detail: reviewedEvidence.detail,
    ...reviewedEvidence.data,
  };
  const reportEvidenceRef = useRef(null);
  const reportEvidenceTriggerRef = useRef(null);
  const pendingImportFocus = useRef(false);
  const [visibleFailureReports, setVisibleFailureReports] = useState(failureReports);
  useEffect(() => setVisibleFailureReports(failureReports), [failureReports]);
  const [knownFailureCount, setKnownFailureCount] = useState(failureReportCount);
  useEffect(() => setKnownFailureCount(failureReportCount), [failureReportCount]);
  useEffect(() => {
    if (reviewed !== null) reportEvidenceRef.current?.focus();
  }, [reviewed]);
  useEffect(() => {
    if (!pendingImportFocus.current || activeTab !== "reports") return;
    pendingImportFocus.current = false;
    focusReportImport();
  }, [activeTab]);
  const displayedReports = reports.map((report) => ({
    ...report,
    authenticity: authenticityViews[report.id] ?? report.authenticity,
  }));
  const applyAuthenticityOverride = async (report, decision, reason) => {
    setAuthenticityOverrideResults((current) => ({
      ...current,
      [report.id]: { state: "pending", detail: "Saving override…" },
    }));
    try {
      const evidence = await submitReportAuthenticityOverride(report.id, decision, reason, request);
      const authenticity = projectAuthenticityViewFromEvidence(
        authenticityViews[report.id] ?? report.authenticity,
        evidence,
      );
      setAuthenticityViews((current) => ({
        ...current,
        [report.id]: authenticity,
      }));
      setAuthenticityOverrideResults((current) => ({
        ...current,
        [report.id]: {
          state: "complete",
          detail:
            authenticity.override?.replayState === "pending"
              ? "Override saved; analytics replay is pending."
              : "Override saved.",
        },
      }));
    } catch (error) {
      setAuthenticityOverrideResults((current) => ({
        ...current,
        [report.id]: {
          state: "failed",
          detail:
            error instanceof Error
              ? error.message
              : "The authenticity override could not be saved.",
        },
      }));
    }
  };
  const reviewReportEvidence = (report, trigger) => {
    reportEvidenceTriggerRef.current = trigger;
    setReviewed({ reportId: report.id, reportType: report.reportType });
  };
  const closeReportEvidence = () => {
    setReviewed(null);
    reportEvidenceTriggerRef.current?.focus();
  };
  const stats = deriveReportStats(
    reports,
    triageItems,
    visibleFailureReports,
    failureReportsRestricted,
    knownFailureCount,
  );
  return (
    <div
      className={reportExplorerClass}
      data-feature="reports-page"
      data-screen="reports"
      data-v2-explorer="reports"
    >
      <header className="flex flex-wrap items-start gap-4" data-section="reports-header">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">Reports</h1>
          <p className="mt-1 text-sm text-ink-soft">
            Ingested reports, count-weighted alignment, and anything still waiting on triage, for{" "}
            <span className="font-mono text-ink">{policyDomain}</span>.
          </p>
        </div>
        <Button
          className="ml-auto"
          intent="primary"
          onClick={() => {
            if (activeTab === "reports") {
              focusReportImport();
            } else {
              pendingImportFocus.current = true;
              setActiveTab("reports");
            }
          }}
        >
          <UploadSimpleIcon aria-hidden="true" />
          Import reports
        </Button>
      </header>

      <section
        aria-label="Report count meanings"
        className="grid min-w-0 gap-3"
        data-point-of-use-explanation="report-counts"
      >
        <div
          aria-label="Report statistics"
          className="phone-stat-strip grid divide-x divide-border border-b border-border bg-surface sm:grid-cols-2 xl:grid-cols-5"
          data-section="report-stats"
          data-v2-stat-strip="reports"
          role="group"
        >
          <ReportStat id="ingested" label="All report files shown" value={stats.ingested} />
          <ReportStat
            id="aggregates"
            label="DMARC aggregate reports shown"
            value={stats.aggregates}
          />
          <ReportStat id="records" label="Records processed" value={stats.records} />
          <ReportStat id="unresolved" label="Unresolved report items" value={stats.unresolved} />
          <ReportStat
            id="failures"
            label={failureReportsRestricted ? "Failure reports" : "Failure reports shown"}
            value={stats.failures}
            note={failureReportsRestricted ? "Admin access required" : undefined}
          />
        </div>
        <Explanation id="report-counts-explanation" summary="What these report counts mean">
          <p>
            All report files shown includes every report type for this domain, including DMARC
            aggregate, DMARC failure, and SMTP TLS reports. Records processed counts the sending
            observations inside them across all shown files. DMARC aggregate reports shown
            identifies the subset that can supply alignment, sending-source, rollout, and
            recommendation evidence. Unresolved report items counts only triage rows attributed to
            this selected domain. Rows received before domain-scoped triage recording are excluded,
            so this is not total triage history. A failure report describes one delivery that failed
            authentication and is kept separate from aggregate reporting totals; failure report
            counts remain visible to non-administrator roles while failure report details require
            administrator access.
          </p>
        </Explanation>
        <p
          className={calloutClass({ className: "text-sm text-ink-soft" })}
          role="note"
          data-report-inclusion-disclosure=""
        >
          Report inclusion is separate from receipt authenticity. The alignment and source-volume
          views identify authentically included, operator-included, and unassessed messages
          separately; operator-included means an operator admitted the report after review, not that
          its receipt became authentic.
        </p>
      </section>

      <Tabs className="min-w-0 flex-col" value={activeTab} onValueChange={setActiveTab}>
        <TabsList
          aria-label="Report views"
          className="w-full justify-start border-b border-border"
          variant="line"
        >
          {reportTabs.map((tab) => (
            <TabsTrigger
              aria-controls={`${tab.id}-panel`}
              id={`${tab.id}-tab`}
              key={tab.id}
              value={tab.id}
            >
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent
          aria-labelledby="reports-tab"
          className="min-w-0 grid gap-6"
          id="reports-panel"
          keepMounted
          value="reports"
        >
          <Panel data-panel="report-import" className={reportViewRegionClass}>
            <ReportImportView
              policyDomain={policyDomain}
              outcomes={importOutcomes}
              busy={importBusy}
              onFiles={onImportFiles}
            />
          </Panel>
          <Panel as="div" data-panel="ingested-reports">
            <CompactReportBrowser
              filters={filters}
              reports={displayedReports}
              onReviewEvidence={reviewReportEvidence}
              reviewingEvidenceReportId={
                reportEvidenceState.state === "idle" ? null : reportEvidenceState.reportId
              }
            />
            <EvidenceAvailabilityNotice availability={evidenceAvailability} />
            <ReportArchivePages
              state={reportIndex}
              page={archivePage}
              onNext={onNextArchivePage}
              onPrevious={onPreviousArchivePage}
              onRetry={onRetryReportIndex ?? reportIndex.retry}
              onReview={reviewReportEvidence}
              reviewedReportId={reviewed?.reportId}
            />
            {reportEvidenceState.state === "idle" ? null : (
              <ReportEvidenceDetail
                ref={reportEvidenceRef}
                evidenceState={reportEvidenceState}
                onClose={closeReportEvidence}
                rowDetails={
                  <>
                    {reviewed?.reportType === "dmarc-aggregate" ? (
                      <DmarcReportRecords
                        key={reviewed.reportId}
                        reportId={reviewed.reportId}
                        request={request}
                      />
                    ) : null}
                    <ReportListEvidence
                      report={displayedReports.find(
                        ({ id }) => id === reportEvidenceState.reportId,
                      )}
                      onReprocess={onReprocess}
                      reprocessingReportId={reprocessingReportId}
                      reprocessResult={reprocessResults[reportEvidenceState.reportId]}
                      onAuthenticityOverride={applyAuthenticityOverride}
                      authenticityOverrideResult={
                        authenticityOverrideResults[reportEvidenceState.reportId]
                      }
                      hasReceiptEvidence={reportEvidenceState.evidence?.evidenceRecorded === true}
                    />
                  </>
                }
              />
            )}
          </Panel>
        </TabsContent>

        <TabsContent
          aria-labelledby="alignment-tab"
          className="min-w-0 grid gap-6"
          id="alignment-panel"
          keepMounted
          value="alignment"
        >
          <div
            aria-label="Domain alignment meanings"
            className="grid gap-6"
            data-point-of-use-explanation="domain-alignment"
            role="region"
          >
            <Explanation id="alignment-explanation" summary="What alignment means for this domain">
              <p>
                A message is aligned when the domain authenticated by the sender matches the domain
                visible to the recipient. Aligned volume supports enforcement; unaligned volume
                identifies sending sources to investigate before tightening policy. Only DMARC
                aggregate report rows contribute to alignment, sending-source, rollout, and
                recommendation evidence; other report types can appear in the report-file total
                without creating those rows.
              </p>
            </Explanation>
            <AlignmentScopeNotice policyDomain={policyDomain} filters={filters} />
            <EvidenceAvailabilityNotice availability={evidenceAvailability} />
            {alignment.totalMessages === 0 && sourceVolume.rows.length === 0 ? (
              hasEvidenceFilters(filters) ? (
                <EmptyState title="No DMARC aggregate report volume matches these filters">
                  No parsed DMARC aggregate report rows match the active reporter or period filters
                  for this domain.
                </EmptyState>
              ) : (
                <EmptyState title="No DMARC aggregate report volume yet">
                  Alignment and sending-source rankings appear after parsed DMARC aggregate report
                  rows are available for this domain. Other report types do not populate these
                  views.
                </EmptyState>
              )
            ) : (
              <>
                {hasOpenedAlignment ? (
                  <ReportCharts alignment={alignment} sourceVolume={sourceVolume} />
                ) : null}
                <Panel className={reportViewRegionClass} data-panel="alignment-breakdown">
                  <AlignmentBreakdownView projection={alignment} />
                </Panel>
                <Panel className={reportViewRegionClass} data-panel="source-volume">
                  <SourceVolumeView projection={sourceVolume} />
                </Panel>
              </>
            )}
          </div>
        </TabsContent>

        <TabsContent
          aria-labelledby="triage-tab"
          className="min-w-0 grid gap-6"
          id="triage-panel"
          keepMounted
          value="triage"
        >
          <div
            aria-label="Report triage meanings"
            className="grid gap-6"
            data-point-of-use-explanation="report-triage"
            role="region"
          >
            <Explanation id="triage-explanation" summary="Why a payload needs triage">
              <p>
                Triage contains domain-keyed arrivals that could not become trusted evidence for
                this domain. Rows received before domain-scoped triage recording are excluded; no
                domain is inferred for them. Reprocess only after the format or authenticity concern
                is understood; doing so asks the pipeline to evaluate the archived payload again and
                does not mark it as valid. Triage items and failure reports are domain-wide and are
                not filtered by the report browser filters.
              </p>
            </Explanation>
            <Panel as="div" data-panel="triage-items">
              {triageItems.length === 0 ? (
                <EmptyState title="No domain-keyed triage items">
                  No unresolved rows attributed to this domain are shown. Earlier unkeyed triage
                  rows may still exist outside this domain-keyed view.
                </EmptyState>
              ) : (
                <ReportBrowserView
                  section="triage"
                  filters={filters}
                  reports={displayedReports}
                  triageItems={triageItems}
                  onReprocess={onReprocess}
                  reprocessingReportId={reprocessingReportId}
                  reprocessResults={reprocessResults}
                />
              )}
            </Panel>
            <Panel className={reportViewRegionClass}>
              <FailureReportControls
                reports={visibleFailureReports}
                restricted={failureReportsRestricted}
                failureCount={knownFailureCount}
                privacy={failureReportPrivacy}
                policyDomain={policyDomain}
                request={request}
                onDeleted={(reportId) => {
                  setVisibleFailureReports((current) =>
                    current.filter((report) => report.id !== reportId),
                  );
                  setKnownFailureCount((current) =>
                    Number.isSafeInteger(current) && current > 0 ? current - 1 : current,
                  );
                }}
                onPurged={(reportIds) => {
                  const purged = new Set(reportIds);
                  setVisibleFailureReports((current) =>
                    current.filter((report) => !purged.has(report.id)),
                  );
                  setKnownFailureCount((current) =>
                    Number.isSafeInteger(current) ? Math.max(0, current - purged.size) : current,
                  );
                }}
              />
              <p className="text-xs text-ink-muted">
                {failureReportPrivacy.retained} {failureReportPrivacy.discarded}{" "}
                {failureReportPrivacy.rawArchive}
              </p>
            </Panel>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function focusReportImport() {
  const heading = globalThis.document.getElementById("report-import-heading");
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: "start" });
}

function hasEvidenceFilters(filters) {
  return Boolean(
    filters?.reporter || filters?.periodStart !== undefined || filters?.periodEnd !== undefined,
  );
}

function AlignmentScopeNotice({ policyDomain, filters }) {
  const parts = [policyDomain];
  if (filters?.reporter) {
    parts.push(`reporter matching "${filters.reporter}"`);
  }
  if (filters?.periodStart !== undefined && filters?.periodEnd !== undefined) {
    parts.push(`period ${filterDate(filters.periodStart)} to ${filterDate(filters.periodEnd)}`);
  } else if (filters?.periodStart !== undefined) {
    parts.push(`period on or after ${filterDate(filters.periodStart)}`);
  } else if (filters?.periodEnd !== undefined) {
    parts.push(`period on or before ${filterDate(filters.periodEnd)}`);
  }
  const scopeLead = hasEvidenceFilters(filters)
    ? `Scope: DMARC aggregate reports for ${parts.join(" · ")}.`
    : `Scope: all DMARC aggregate reports for ${policyDomain}.`;
  const listOnlyNote = filters?.reportType ? " Report type filters the report list only." : "";
  return (
    <p
      className={calloutClass({ className: "text-sm text-ink-soft" })}
      data-alignment-scope=""
      role="note"
    >
      {scopeLead} Source volume aggregates all matching reports; alignment observations show up to
      the newest 100 matching rows.{listOnlyNote}
    </p>
  );
}

export function EvidenceAvailabilityNotice({ availability }) {
  if (availability === "retention-expired") {
    return (
      <p
        className={calloutClass({ tone: "warn", className: "text-sm text-ink-soft" })}
        role="status"
      >
        Retention expired for this window
      </p>
    );
  }
  if (availability === "never-received") {
    return (
      <p className={calloutClass({ className: "text-sm text-ink-soft" })} role="status">
        No reports received for this window
      </p>
    );
  }
  return null;
}

export function CompactReportBrowser({
  filters,
  reports,
  onReviewEvidence,
  reviewingEvidenceReportId = null,
}) {
  return (
    <section
      aria-labelledby="report-browser-heading"
      className="border-y border-border bg-surface"
      data-v2-list="report-browser"
    >
      <div className="grid gap-3 border-b border-border px-6 py-4">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Ingested evidence
          </p>
          <h2 className="text-md font-semibold text-ink" id="report-browser-heading">
            Report browser
          </h2>
          <p className="text-xs text-ink-muted">
            Matching reports by newest period end, not by receipt time.
          </p>
          <p className="mt-1 text-xs text-ink-soft" data-report-filter-scope="">
            Reporter and period filters also scope the Alignment &amp; volume tab and charts. Report
            type filters the report list only; alignment and source volume always use DMARC
            aggregate reports. Needs triage and failure reports remain domain-wide.
          </p>
        </div>
        <form
          className="grid items-end gap-3 md:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_1fr_auto]"
          role="search"
          aria-label="Filter reports"
          onSubmit={(event) => {
            event.preventDefault();
            const params = new URLSearchParams();
            for (const [name, value] of new FormData(event.currentTarget)) {
              if (typeof value === "string" && (name === "policyDomain" || value.trim() !== "")) {
                params.append(name, value);
              }
            }
            navigate(`/reports?${params}`);
          }}
        >
          <input type="hidden" name="policyDomain" value={filters.policyDomain ?? ""} />
          <label className="grid gap-1 text-xs text-ink-muted">
            Reporter
            <input
              className={filterControlClass}
              name="reporter"
              defaultValue={filters.reporter ?? ""}
            />
          </label>
          <label className="grid gap-1 text-xs text-ink-muted">
            Period starts on or after
            <input
              className={filterControlClass}
              type="date"
              name="periodStart"
              defaultValue={filterDate(filters.periodStart)}
            />
          </label>
          <label className="grid gap-1 text-xs text-ink-muted">
            Period ends on or before
            <input
              className={filterControlClass}
              type="date"
              name="periodEnd"
              defaultValue={filterDate(filters.periodEnd)}
            />
          </label>
          <label className="grid gap-1 text-xs text-ink-muted">
            Report type
            <select
              className={filterControlClass}
              name="reportType"
              defaultValue={filters.reportType ?? ""}
            >
              <option value="">All report types</option>
              <option value="dmarc-aggregate">DMARC aggregate</option>
              <option value="dmarc-failure">DMARC failure</option>
              <option value="tlsrpt">SMTP TLS</option>
              <option value="unknown">Unknown</option>
            </select>
          </label>
          <Button intent="outline" type="submit">
            Apply filters
          </Button>
        </form>
      </div>
      <Explanation
        className="border-b border-border"
        id="report-row-explanation"
        summary="How to read report rows"
      >
        <p>
          Authenticity confidence is an assessment of the receipt evidence, not proof of the
          sender's identity. Analytics Engine is append-only: excluding a report prevents future use
          but cannot subtract rollups already written.
        </p>
      </Explanation>
      {reports.length === 0 ? (
        <p role="status" className="px-6 py-8 text-sm text-ink-soft">
          No reports match these filters.
        </p>
      ) : (
        <div
          className="phone-list w-full max-w-full overflow-x-auto"
          tabIndex={0}
          role="region"
          aria-label="Scrollable report table"
        >
          <PhoneTable.Table className="w-full border-collapse text-sm">
            <caption className="sr-only">Ingested reports, newest report period first</caption>
            <PhoneTable.Head className="sticky top-0 bg-surface">
              <PhoneTable.Row>
                <PhoneTable.Heading className={tableHeadFirstClass} scope="col">
                  Reporter and type
                </PhoneTable.Heading>
                <PhoneTable.Heading className={tableHeadClass} scope="col" aria-sort="descending">
                  Report period
                </PhoneTable.Heading>
                <PhoneTable.Heading className={`${tableHeadClass} text-right`} scope="col">
                  Records
                </PhoneTable.Heading>
                <PhoneTable.Heading className={tableHeadClass} scope="col">
                  Evidence
                </PhoneTable.Heading>
                <PhoneTable.Heading className={tableHeadLastClass} scope="col">
                  Actions
                </PhoneTable.Heading>
              </PhoneTable.Row>
            </PhoneTable.Head>
            <PhoneTable.Body>
              {reports.map((report) => (
                <CompactReportRow
                  key={report.id}
                  report={report}
                  onReviewEvidence={onReviewEvidence}
                  reviewingEvidence={reviewingEvidenceReportId === report.id}
                />
              ))}
            </PhoneTable.Body>
          </PhoneTable.Table>
        </div>
      )}
    </section>
  );
}

function CompactReportRow({ report, onReviewEvidence, reviewingEvidence }) {
  return (
    <PhoneTable.Row className="border-b border-border hover:bg-hover" data-report-row={report.id}>
      <PhoneTable.Heading className={`${tableCellFirstClass} wrap-anywhere py-2`} scope="row">
        <span className="font-medium text-ink">{report.reporterName ?? "Unknown reporter"}</span>
        <span className="block text-xs font-normal text-ink-muted">
          {reportTypeLabel(report.reportType)}
        </span>
      </PhoneTable.Heading>
      <PhoneTable.Cell
        className={`phone-list-pair ${tableCellClass} font-mono text-xs text-ink-muted`}
      >
        <PhoneTable.Label>Report period</PhoneTable.Label>
        {compactReportRange(report.periodStart, report.periodEnd)}
      </PhoneTable.Cell>
      <PhoneTable.Cell
        className={`phone-list-pair ${tableCellClass} text-right font-mono tabular-nums`}
      >
        <PhoneTable.Label>Records</PhoneTable.Label>
        <span>{new Intl.NumberFormat("en-GB").format(report.recordCount)}</span>
      </PhoneTable.Cell>
      <PhoneTable.Cell className={tableCellClass}>
        <PhoneTable.Label>Evidence</PhoneTable.Label>
        {report.reportType === "tlsrpt" ? (
          <span className="text-xs text-ink-muted">
            {warningSummary(report.warnings)} · {archiveSummary(report.archive)}
          </span>
        ) : (
          <ReportRowStatus presentation={reportRowStatus(report)} />
        )}
      </PhoneTable.Cell>
      <PhoneTable.Cell className={tableCellLastClass}>
        {typeof onReviewEvidence === "function" ? (
          <Button
            intent="outline"
            aria-controls="report-evidence-detail"
            aria-expanded={reviewingEvidence}
            title="Receipt evidence"
            onClick={(event) => onReviewEvidence(report, event.currentTarget)}
          >
            <FileTextIcon aria-hidden="true" />
            <span>Receipt evidence</span>
          </Button>
        ) : null}
      </PhoneTable.Cell>
    </PhoneTable.Row>
  );
}

function ReportListEvidence({
  report,
  onReprocess,
  onAuthenticityOverride,
  authenticityOverrideResult,
  reprocessingReportId,
  reprocessResult,
  hasReceiptEvidence,
}) {
  if (report === undefined) return null;
  const { warnings, authenticity } = report;
  const reasons = authenticity?.reasons;
  const canReprocess =
    typeof onReprocess === "function" &&
    typeof report.archive?.objectKey === "string" &&
    report.archive.objectKey.length > 0;
  return (
    <div className="grid gap-4 border-t border-border pt-4 text-sm text-ink-soft">
      {hasReceiptEvidence ? null : (
        <>
          {warnings?.state === "unavailable" ? (
            <p>{warnings.detail ?? "Parse warnings are unavailable."}</p>
          ) : (
            <ReportWarnings warnings={warnings?.items} />
          )}
          {reasons?.length > 0 ? <ReportAuthenticityReasons reasons={reasons} /> : null}
        </>
      )}
      {authenticity?.detail ? <p>{authenticity.detail}</p> : null}
      <AuthenticityOverrideDetail
        report={report}
        onAuthenticityOverride={onAuthenticityOverride}
        result={authenticityOverrideResult}
      />
      <div>
        <h4 className="font-semibold text-ink">Archive</h4>
        <p>{report.archive?.detail ?? "Archive state is unavailable."}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {report.archive?.state === "available" &&
          typeof report.archive.downloadHref === "string" ? (
            <Button as="a" intent="outline" href={report.archive.downloadHref} download>
              <DownloadSimpleIcon aria-hidden="true" /> Download
            </Button>
          ) : null}
          {canReprocess ? (
            <Button
              intent="outline"
              disabled={reprocessingReportId !== null}
              onClick={() => onReprocess(report)}
            >
              {reprocessingReportId === report.id ? "Queueing…" : "Reprocess"}
            </Button>
          ) : null}
        </div>
        <CompactReprocessResult result={reprocessResult} />
      </div>
    </div>
  );
}

function AuthenticityOverrideDetail({ report, onAuthenticityOverride, result }) {
  const [reasonError, setReasonError] = useState("");
  const reasonErrorId = useId();
  const authenticity = report.authenticity;
  const pending = result?.state === "pending";
  if (
    typeof onAuthenticityOverride !== "function" ||
    authenticity?.evidenceRecorded !== true ||
    authenticity.excludedFromAnalyticsByDefault === null ||
    authenticity.excludedFromAnalyticsByDefault === undefined
  ) {
    return null;
  }
  return (
    <form
      className="mt-4 grid gap-3 border-t border-border pt-4"
      aria-label={`Authenticity override for report ${String(report.id)}`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const decision = event.nativeEvent?.submitter?.getAttribute("value");
        const reason = new globalThis.FormData(event.currentTarget).get("reason");
        if (typeof reason !== "string" || reason.trim() === "") {
          setReasonError("Enter a non-empty operator reason before saving an override.");
          return;
        }
        setReasonError("");
        if (decision === "include" || decision === "exclude") {
          onAuthenticityOverride(report, decision, reason.trim());
        }
      }}
    >
      <label className="grid gap-1 text-xs text-ink-muted">
        Operator reason
        <textarea
          aria-describedby={reasonError ? reasonErrorId : undefined}
          aria-invalid={reasonError ? true : undefined}
          className="min-h-16 rounded-sm border border-strong bg-raised px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          disabled={pending}
          name="reason"
          onChange={() => {
            if (reasonError !== "") setReasonError("");
          }}
          required
          maxLength={1000}
        />
      </label>
      {reasonError === "" ? null : (
        <p className="text-sm text-fail" id={reasonErrorId} role="alert">
          {reasonError}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending} intent="outline" type="submit" name="decision" value="include">
          Include in future analytics
        </Button>
        <Button disabled={pending} intent="outline" type="submit" name="decision" value="exclude">
          Exclude from future analytics
        </Button>
        {authenticity.override === null || authenticity.override === undefined ? null : (
          <Button
            disabled={pending}
            intent="outline"
            type="button"
            onClick={() => onAuthenticityOverride(report, "clear", "")}
          >
            Clear override
          </Button>
        )}
      </div>
      {result === undefined ? null : (
        <p role={result.state === "failed" ? "alert" : "status"}>{result.detail}</p>
      )}
    </form>
  );
}

function CompactReprocessResult({ result }) {
  if (result === undefined) return null;
  return result.state === "complete" ? (
    <p role="status">
      {result.outcome?.queued ? "Queued for parsing." : "Stored, but not queued."}
    </p>
  ) : (
    <p role="alert">Reprocess request rejected. {result.reason}</p>
  );
}

function compactReportRange(periodStart, periodEnd) {
  const start = epochSecondsLabel(periodStart).split(",", 1)[0];
  const end = epochSecondsLabel(periodEnd).split(",", 1)[0];
  return start === end ? start : `${start} - ${end}`;
}

function filterDate(value) {
  return value === undefined ? "" : new Date(value * 1_000).toISOString().slice(0, 10);
}

function reportTypeLabel(reportType) {
  return (
    {
      "dmarc-aggregate": "DMARC aggregate",
      "dmarc-failure": "DMARC failure",
      tlsrpt: "SMTP TLS",
      unknown: "Unknown",
    }[reportType] ?? "Unknown"
  );
}

function warningSummary(warnings) {
  if (warnings?.state === "unavailable") return "Warnings unavailable";
  const count = Array.isArray(warnings?.items) ? warnings.items.length : 0;
  return count === 1 ? "1 parse warning" : `${String(count)} parse warnings`;
}

function archiveSummary(archive) {
  if (archive?.state === "available") return "Archived";
  if (archive?.state === "retention-expired") return "Archive expired";
  return "Archive unavailable";
}

function reportRowStatus(report) {
  const warnings = Array.isArray(report.warnings?.items) ? report.warnings.items : [];
  const note = [
    warningSummary(report.warnings),
    report.authenticity?.label ?? "Authenticity unknown",
    archiveSummary(report.archive),
  ].join(" · ");
  if (report.authenticity?.state === "low") {
    return { status: "fail", note };
  }
  if (
    warnings.length > 0 ||
    report.authenticity?.state === "medium" ||
    report.archive?.state === "retention-expired"
  ) {
    return { status: "warn", note };
  }
  if (
    report.warnings?.state === "unavailable" ||
    report.authenticity?.state !== "high" ||
    report.archive?.state !== "available"
  ) {
    return { status: null, note };
  }
  return { status: "ok", note };
}

function ReportRowStatus({ presentation }) {
  return (
    <StatusWord
      data-v2-status-word="report"
      label={presentation.status === null ? "Unknown" : undefined}
      note={presentation.note}
      status={presentation.status ?? "info"}
    />
  );
}

export const FAILURE_REPORT_DELETION_NOTICE =
  "Permanently deletes this failure report's report row, minimized failure detail, warnings, authenticity evidence, override history, replay state, any triage rows for the same archived object, and the raw archived object. It retains only a content-free purge tombstone. Other reports and archived objects are not removed.";

export const FAILURE_REPORT_DOMAIN_PURGE_NOTICE =
  "Permanently deletes up to 16 failure reports for this policy domain per request. Each deletion removes the same raw and derived data as single-report deletion. Reports for other policy domains are not removed; repeat only when the result says more remain.";

function ReportArchivePages({
  state,
  page,
  onNext,
  onPrevious,
  onRetry,
  onReview,
  reviewedReportId,
}) {
  if (state.status === "idle") return null;
  const reports =
    state.status === "ready" && Array.isArray(state.data?.reports) ? state.data.reports : [];
  const cursor = state.status === "ready" ? state.data?.nextCursor : null;
  return (
    <div className="grid min-w-0 gap-3 px-6 py-4 text-sm text-ink-soft">
      <ReportIndexCoverage state={state} page={page} onRetry={onRetry} />
      <details className="min-w-0">
        <summary className="cursor-pointer font-medium text-ink">
          Browse reports by receipt time
        </summary>
        <p className="my-2">All reports for this domain, without the filters above.</p>
        <div
          className="flex flex-wrap items-center gap-3"
          aria-label="Report archive pages"
          role="group"
        >
          <Button disabled={page <= 1 || state.status === "loading"} onClick={onPrevious}>
            Previous archive page
          </Button>
          <p role="status">Page {page}</p>
          <Button disabled={!isText(cursor)} onClick={() => onNext(cursor)}>
            Next archive page
          </Button>
        </div>
        <ul className="mt-3 divide-y divide-border">
          {reports.map((report) => (
            <li key={report.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 break-words">
                {reportTypeLabel(report.reportType)} · <Timestamp value={report.receivedAt} />
              </span>
              <Button
                aria-controls="report-evidence-detail"
                aria-expanded={reviewedReportId === report.id}
                onClick={(event) => onReview(report, event.currentTarget)}
              >
                View report {report.id}
              </Button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

export function ReportIndexCoverage({ state, page = 1, onRetry = undefined }) {
  if (state.status === "idle") return null;
  if (state.status === "loading") {
    return (
      <p className="font-mono text-xs text-ink-muted" role="status">
        Loading report archive index…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <ErrorState
        title="Report archive index is unavailable"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Try again to load report archive index" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        {state.detail}
      </ErrorState>
    );
  }
  const reports = Array.isArray(state.data?.reports) ? state.data.reports : null;
  const nextCursor = state.data?.nextCursor;
  if (reports === null || (nextCursor !== null && !isText(nextCursor))) {
    return (
      <ErrorState
        title="Report archive index response was invalid"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Try again to load report archive index" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        The report archive index response was invalid.
      </ErrorState>
    );
  }
  return (
    <p className="font-mono text-xs text-ink-muted" aria-label="Report archive index coverage">
      Report archive index: {String(reports.length)} {page === 1 ? "newest " : ""}summaries loaded
      for this domain.{" "}
      {nextCursor === null
        ? "This is the final page."
        : "More summaries are available through the next archive-index page."}
    </p>
  );
}

export function ReportEvidenceDetail({ ref, evidenceState, onClose, rowDetails = null }) {
  const evidence = evidenceState.state === "ready" ? evidenceState.evidence : null;
  const summary = evidenceState.state === "ready" ? (evidenceState.summary ?? null) : null;
  return (
    <section
      className="grid gap-4 border-y border-border bg-surface px-6 py-5"
      ref={ref}
      id="report-evidence-detail"
      aria-labelledby="report-evidence-heading"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <h3 className="text-md font-semibold text-ink" id="report-evidence-heading">
        Receipt evidence for report {String(evidenceState.reportId)}
      </h3>
      {evidenceState.state === "loading" ? <p role="status">Loading receipt evidence…</p> : null}
      {evidenceState.state === "error" ? <p role="alert">{evidenceState.detail}</p> : null}
      {summary === null ? null : <ReportSummaryDetail summary={summary} />}
      {evidence === null ? null : evidence.evidenceRecorded ? (
        <RecordedReportEvidence evidence={evidence} />
      ) : (
        <dl>
          <DetailField label="Evidence capture" value="Not recorded" />
          <DetailField label="Detected format" value={evidence.detectedFormat} />
          <DetailField label="Schema generation" value={evidence.schemaGeneration} />
          <DetailField
            label="Report received"
            value={formatOperatorTimestamp(evidence.receivedAt)}
          />
          <DetailField
            label="Why evidence is unavailable"
            value="This report predates receipt-evidence capture. Missing evidence is unknown, not empty."
          />
        </dl>
      )}
      {rowDetails}
      <Button intent="ghost" onClick={onClose}>
        Close receipt evidence
      </Button>
    </section>
  );
}

const reportRecordsPageSize = 25;
const reportRecordColumns = [
  ["sourceIp", "Source IP"],
  ["count", "Messages"],
  ["disposition", "Disposition"],
  ["dkimEvaluated", "DKIM alignment"],
  ["spfEvaluated", "SPF alignment"],
  ["headerFrom", "Header From"],
];

function DmarcReportRecords({ reportId, request }) {
  const announce = useStatusAnnouncement();
  const [offset, setOffset] = useState(0);
  const pageChanged = useRef(false);
  const lastAnnouncedLoad = useRef(/** @type {string | null} */ (null));
  const state = useLoad(
    useMemo(
      () => (signal) =>
        requestData(
          `/api/v1/reports/${String(reportId)}/records?limit=${reportRecordsPageSize}&offset=${offset}`,
          {
            request,
            signal,
            invalidResponseError: "The parsed records response was invalid.",
            validate: (data) =>
              Array.isArray(data?.rows) &&
              data.rows.length <= reportRecordsPageSize &&
              (data.availability === "retention-expired"
                ? data.rows.length === 0 && data.nextOffset === null
                : data.availability === "available" &&
                  (data.nextOffset === null ||
                    (Number.isSafeInteger(data.nextOffset) && data.nextOffset > offset))),
          },
        ),
      [offset, reportId, request],
    ),
  );
  const data = state.data;
  useEffect(() => {
    if (state.status !== "ready" || data === undefined) return;
    const key = `${reportId}:${offset}:${data.availability}:${data.rows.length}:${String(data.nextOffset)}`;
    if (lastAnnouncedLoad.current === key) return;
    if (data.availability === "retention-expired") {
      lastAnnouncedLoad.current = key;
      pageChanged.current = false;
      announce("Retention expired for this report's parsed records.");
      return;
    }
    if (data.rows.length === 0) {
      lastAnnouncedLoad.current = key;
      pageChanged.current = false;
      announce(offset === 0 ? "This report has no parsed records." : "No more parsed records.");
      return;
    }
    if (pageChanged.current) {
      lastAnnouncedLoad.current = key;
      pageChanged.current = false;
      const page = Math.floor(offset / reportRecordsPageSize) + 1;
      announce(
        `Parsed DMARC records page ${page}: showing ${data.rows.length} ${
          data.rows.length === 1 ? "record" : "records"
        }.`,
      );
    }
  }, [announce, data, offset, reportId, state.status]);
  return (
    <section className="grid min-w-0 gap-3 text-sm" aria-labelledby="report-records-heading">
      <h4 className="font-semibold text-ink" id="report-records-heading">
        Parsed DMARC records
      </h4>
      {state.status === "loading" ? <p>Loading parsed records…</p> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Parsed records are unavailable"
          action={<Button onClick={state.retry}>Try again</Button>}
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {data?.availability === "retention-expired" ? (
        <p>Retention expired for this report's parsed records.</p>
      ) : data?.rows.length === 0 ? (
        <p>{offset === 0 ? "This report has no parsed records." : "No more parsed records."}</p>
      ) : data === undefined ? null : (
        <div className="phone-list w-full min-w-0">
          <PhoneTable.Table
            className="w-full border-collapse text-left text-sm"
            aria-labelledby="report-records-heading"
          >
            <PhoneTable.Head>
              <PhoneTable.Row>
                {reportRecordColumns.map(([key, label]) => (
                  <PhoneTable.Heading className={tableHeadClass} key={key} scope="col">
                    {label}
                  </PhoneTable.Heading>
                ))}
              </PhoneTable.Row>
            </PhoneTable.Head>
            <PhoneTable.Body>
              {data.rows.map((row) => (
                <PhoneTable.Row className="border-b border-border" key={row.rowId}>
                  <PhoneTable.Heading className={tableCellClass} scope="row">
                    {row.sourceIp}
                  </PhoneTable.Heading>
                  {reportRecordColumns.slice(1).map(([key, label]) => (
                    <PhoneTable.Cell className={`${tableCellClass} wrap-anywhere`} key={key}>
                      <PhoneTable.Label>{label}</PhoneTable.Label>
                      {row[key] ?? "Unknown"}
                    </PhoneTable.Cell>
                  ))}
                </PhoneTable.Row>
              ))}
            </PhoneTable.Body>
          </PhoneTable.Table>
        </div>
      )}
      {data?.availability !== "retention-expired" && (offset > 0 || data?.nextOffset != null) ? (
        <div className="flex flex-wrap gap-2" aria-label="Report record pages" role="group">
          <Button
            disabled={offset === 0 || state.status === "loading"}
            onClick={() => {
              pageChanged.current = true;
              setOffset(offset - reportRecordsPageSize);
            }}
          >
            Previous records page
          </Button>
          <Button
            disabled={data?.nextOffset == null}
            onClick={() => {
              pageChanged.current = true;
              setOffset(data.nextOffset);
            }}
          >
            Next records page
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function ReportSummaryDetail({ summary }) {
  return (
    <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Canonical report summary">
      <DetailField label="Report type" value={summary.reportType} />
      <DetailField label="Policy domain" value={summary.policyDomain} />
      <DetailField label="Period start" value={epochSecondsLabel(summary.periodStart)} />
      <DetailField label="Period end" value={epochSecondsLabel(summary.periodEnd)} />
      <DetailField label="Records" value={String(summary.recordCount)} />
    </dl>
  );
}

export function epochSecondsLabel(value) {
  const date = new Date(value * 1_000);
  if (Number.isNaN(date.valueOf())) return `${String(value)} seconds since epoch`;
  return formatOperatorTimestamp(date.toISOString());
}

function RecordedReportEvidence({ evidence }) {
  const { authenticity, warnings } = evidence;
  const { reasons } = authenticity;
  return (
    <>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <DetailField label="Evidence capture" value="Recorded at receipt" />
        <DetailField label="Detected format" value={evidence.detectedFormat} />
        <DetailField label="Schema generation" value={evidence.schemaGeneration} />
        <DetailField label="Report received" value={formatOperatorTimestamp(evidence.receivedAt)} />
        <DetailField label="Stored byte size" value={String(evidence.rawSize)} />
        <DetailField label="SHA-256" value={evidence.sha256} />
        <DetailField
          label="Authenticity assessed"
          value={
            authenticity.assessedAt === null
              ? "Not evaluated at receipt"
              : formatOperatorTimestamp(authenticity.assessedAt)
          }
        />
        <DetailField
          label="Trusted receipt provenance"
          value={
            authenticity.provenance === null
              ? "Unavailable"
              : `${authenticity.provenance.source} observed ${formatOperatorTimestamp(authenticity.provenance.observedAt)}`
          }
        />
      </dl>
      <ReportWarnings warnings={warnings} />
      <ReportAuthenticityReasons reasons={reasons} />
    </>
  );
}

function ReportWarnings({ warnings }) {
  if (!Array.isArray(warnings)) return null;
  if (warnings.length === 0) return <p>No parse warnings were recorded.</p>;
  return (
    <ol
      aria-label="Parse warnings recorded at receipt"
      className="grid list-decimal gap-2 pl-5 text-sm text-ink-soft"
    >
      {warnings.map((warning, index) => (
        <li key={`${warning.code}-${String(index)}`}>
          <strong>{warning.code}: </strong>
          {warning.message}
          {warning.path === null ? "" : ` (${warning.path})`}
        </li>
      ))}
    </ol>
  );
}

function ReportAuthenticityReasons({ reasons }) {
  if (reasons.length === 0) return <p>No authenticity reasons were recorded.</p>;
  return (
    <ol
      aria-label="Authenticity reasons recorded at receipt"
      className="grid list-decimal gap-2 pl-5 text-sm text-ink-soft"
    >
      {reasons.map((reason, index) => (
        <li key={`${reason.code}-${String(index)}`}>
          <strong>
            {reason.code} · {reason.signal}:{" "}
          </strong>
          {reason.detail}
        </li>
      ))}
    </ol>
  );
}

export async function loadReportEvidence(reportId, request = defaultFetch, signal = undefined) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid report ID is required.");
  }
  const response = await request(`/api/v1/reports/${String(reportId)}/evidence`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(
      body?.error?.message ??
        `The receipt evidence request failed with ${String(response.status)}.`,
    );
  }
  const evidence = sanitizeReportEvidence(body.data?.evidence, reportId);
  if (evidence === null) throw new Error("The receipt evidence response was invalid.");
  return evidence;
}

export async function loadReportSummary(reportId, request = defaultFetch, signal = undefined) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid report ID is required.");
  }
  const response = await request(`/api/v1/reports/${String(reportId)}`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(
      body?.error?.message ?? `The report summary request failed with ${String(response.status)}.`,
    );
  }
  const value = body.data?.report;
  if (
    value === null ||
    typeof value !== "object" ||
    value.id !== reportId ||
    !REPORT_TYPES.has(value.reportType) ||
    !isDomainOnly(value.policyDomain) ||
    !nonNegativeInteger(value.periodStart) ||
    !nonNegativeInteger(value.periodEnd) ||
    !isText(value.receivedAt) ||
    !nonNegativeInteger(value.recordCount)
  ) {
    throw new Error("The report summary response was invalid.");
  }
  return {
    id: reportId,
    reportType: value.reportType,
    policyDomain: value.policyDomain,
    periodStart: value.periodStart,
    periodEnd: value.periodEnd,
    receivedAt: value.receivedAt,
    recordCount: value.recordCount,
  };
}

const REPORT_TYPES = new Set(["dmarc-aggregate", "dmarc-failure", "tlsrpt", "unknown"]);

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function sanitizeReportEvidence(value, reportId) {
  if (
    value === null ||
    typeof value !== "object" ||
    value.reportId !== reportId ||
    !isText(value.receivedAt) ||
    !isText(value.detectedFormat) ||
    !isText(value.schemaGeneration)
  ) {
    return null;
  }
  const common = {
    reportId,
    receivedAt: value.receivedAt,
    detectedFormat: value.detectedFormat,
    schemaGeneration: value.schemaGeneration,
  };
  if (value.evidenceRecorded === false) {
    if (
      value.reason !== "predates-evidence-capture" ||
      value.rawSize !== null ||
      value.sha256 !== null ||
      value.warnings !== null ||
      value.authenticity !== null
    ) {
      return null;
    }
    return { ...common, evidenceRecorded: false, reason: value.reason };
  }
  if (
    value.evidenceRecorded !== true ||
    !Number.isSafeInteger(value.rawSize) ||
    value.rawSize < 0 ||
    !/^[0-9a-f]{64}$/u.test(value.sha256) ||
    !Array.isArray(value.warnings)
  ) {
    return null;
  }
  const warnings = value.warnings.map(sanitizeEvidenceWarning);
  const authenticity = sanitizeEvidenceAuthenticity(value.authenticity);
  if (warnings.some((warning) => warning === null) || authenticity === null) return null;
  return {
    ...common,
    evidenceRecorded: true,
    rawSize: value.rawSize,
    sha256: value.sha256,
    warnings,
    authenticity,
  };
}

function sanitizeEvidenceWarning(value) {
  return value !== null &&
    typeof value === "object" &&
    isText(value.code) &&
    isText(value.message) &&
    (value.path === null || isText(value.path))
    ? { code: value.code, message: value.message, path: value.path }
    : null;
}

function sanitizeEvidenceAuthenticity(value) {
  if (value === null || typeof value !== "object") return null;
  const provenance = value.provenance;
  if (
    provenance !== null &&
    (typeof provenance !== "object" ||
      (provenance.source !== "arc-sealed-receipt" && provenance.source !== "operator-upload") ||
      !isText(provenance.observedAt))
  ) {
    return null;
  }
  if (value.reasons !== null && !Array.isArray(value.reasons)) return null;
  const reasons = (value.reasons ?? []).map((reason) =>
    reason !== null &&
    typeof reason === "object" &&
    isText(reason.code) &&
    (reason.signal === "supporting" ||
      reason.signal === "concerning" ||
      reason.signal === "unknown") &&
    isText(reason.detail)
      ? { code: reason.code, signal: reason.signal, detail: reason.detail }
      : null,
  );
  if (reasons.some((reason) => reason === null)) return null;
  return {
    assessedAt: value.assessedAt === null || isText(value.assessedAt) ? value.assessedAt : null,
    provenance:
      provenance === null ? null : { source: provenance.source, observedAt: provenance.observedAt },
    reasons,
  };
}

export function FailureReportControls({
  reports,
  restricted = false,
  failureCount = undefined,
  privacy,
  policyDomain,
  request = defaultFetch,
  onDeleted,
  onPurged = (_value) => {},
}) {
  // A new object each time a report is opened, so opening the same one reads it again.
  const [opened, setOpened] = useState(/** @type {{reportId:number}|null} */ (null));
  const selectedId = opened?.reportId ?? null;
  const detail = useLoad(
    useMemo(
      () =>
        opened === null
          ? null
          : (signal) => loadFailureReportDetail(opened.reportId, request, signal),
      [opened, request],
    ),
  );
  // A failed deletion replaces the detail of the report it was for.
  const [deletionError, setDeletionError] = useState(
    /** @type {{opened:object, message:string}|null} */ (null),
  );
  const detailError =
    opened !== null && deletionError?.opened === opened
      ? deletionError.message
      : detail.status === "error"
        ? detail.detail
        : null;
  const detailReady = detailError === null && detail.status === "ready";
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletionStatus, setDeletionStatus] = useState(null);
  const [purgeConfirming, setPurgeConfirming] = useState(false);
  const [purgeConfirmationText, setPurgeConfirmationText] = useState("");
  const [purging, setPurging] = useState(false);
  const [purgeStatus, setPurgeStatus] = useState(null);
  const [purgeHasMore, setPurgeHasMore] = useState(false);
  const detailRef = useRef(null);
  const purgeStatusRef = useRef(null);
  const deletionStatusRef = useRef(null);
  const triggerRef = useRef(null);

  useEffect(() => {
    if (detailReady || detailError !== null) detailRef.current?.focus();
  }, [detailReady, detailError]);

  useEffect(() => {
    if (purgeStatus !== null && !purgeConfirming) purgeStatusRef.current?.focus();
  }, [purgeStatus, purgeConfirming]);

  useEffect(() => {
    if (deletionStatus !== null) deletionStatusRef.current?.focus();
  }, [deletionStatus]);

  const closeDetail = () => {
    setOpened(null);
    setConfirming(false);
    triggerRef.current?.focus();
  };

  const openDetail = (reportId, trigger) => {
    triggerRef.current = trigger;
    setOpened({ reportId });
    setConfirming(false);
    setDeletionStatus(null);
  };

  const confirmDelete = async () => {
    if (selectedId === null || deleting) return;
    setDeleting(true);
    try {
      await deleteFailureReport(selectedId, request);
      const deletedId = selectedId;
      setOpened(null);
      setConfirming(false);
      setDeletionStatus(
        `Failure report ${String(deletedId)} was permanently deleted. Other reports and archived objects were left unchanged.`,
      );
      onDeleted(deletedId);
    } catch (error) {
      setDeletionError({
        opened,
        message:
          error instanceof Error ? error.message : "The failure report could not be deleted.",
      });
      setConfirming(false);
    } finally {
      setDeleting(false);
    }
  };

  const closePurge = () => {
    setPurgeConfirming(false);
    setPurgeConfirmationText("");
    setPurgeStatus(null);
  };

  const confirmDomainPurge = async () => {
    if (purging) return;
    setPurging(true);
    setPurgeStatus(null);
    try {
      const purge = await purgeFailureReportsForDomain(policyDomain, request);
      if (selectedId !== null && purge.purgedReportIds.includes(selectedId)) {
        setOpened(null);
        setConfirming(false);
      }
      onPurged(purge.purgedReportIds);
      setPurgeConfirming(false);
      setPurgeConfirmationText("");
      setPurgeHasMore(purge.hasMore);
      setPurgeStatus(formatFailureReportPurgeStatus(purge));
    } catch (error) {
      setPurgeStatus(
        error instanceof Error ? error.message : "The bounded failure-report purge failed.",
      );
    } finally {
      setPurging(false);
    }
  };

  return (
    <section
      aria-labelledby="failure-reports-heading"
      className="grid gap-4"
      data-v2-list="failure-reports"
    >
      <div>
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Needs triage
        </p>
        <h2 className="text-md font-semibold text-ink" id="failure-reports-heading">
          DMARC failure reports
        </h2>
        <p className="mt-1 text-sm text-ink-soft">{privacy.retained}</p>
      </div>
      {purgeStatus === null || purgeConfirming ? null : (
        <p
          className={calloutClass({
            surface: "none",
            density: "tight",
            className: "text-sm text-ink-soft",
          })}
          ref={purgeStatusRef}
          role="status"
          tabIndex={-1}
        >
          {purgeStatus}
        </p>
      )}
      {deletionStatus === null ? null : (
        <p
          className={calloutClass({
            tone: "ok",
            surface: "none",
            density: "tight",
            className: "text-sm text-ink-soft",
          })}
          ref={deletionStatusRef}
          role="status"
          tabIndex={-1}
        >
          {deletionStatus}
        </p>
      )}
      {restricted ? (
        <div
          className={calloutClass({ surface: "none" })}
          data-failure-reports-restricted="true"
          role="status"
        >
          <h3 className="text-sm font-semibold text-ink">
            Failure report details require administrator access
          </h3>
          <p className="mt-1 text-sm text-ink-soft">
            {restrictedFailureReportMessage(failureCount)}
          </p>
        </div>
      ) : reports.length === 0 ? (
        <div className={calloutClass({ surface: "none" })} role="status">
          <h3 className="text-sm font-semibold text-ink">No failure reports received</h3>
          <p className="mt-1 text-sm text-ink-soft">
            Most major providers do not send DMARC failure reports. An empty list is normal and does
            not mean aggregate reporting is broken.
          </p>
        </div>
      ) : (
        <ol className="divide-y divide-border border-y border-border">
          {reports.map((report) => (
            <li className="px-6 py-3" key={report.id}>
              <article
                className="grid items-center gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
                aria-labelledby={`failure-report-summary-${String(report.id)}`}
                data-failure-report-source={report.title}
              >
                <h3
                  className="font-mono text-sm font-medium text-ink"
                  id={`failure-report-summary-${String(report.id)}`}
                >
                  {report.authFailure.length === 0
                    ? report.title
                    : `${report.title} · ${report.authFailure.join(", ")}`}
                </h3>
                <p className="text-xs text-ink-muted">
                  Received <Timestamp value={report.receivedAt} />
                </p>
                <Button
                  intent="ghost"
                  aria-controls="failure-report-detail"
                  aria-expanded={selectedId === report.id}
                  onClick={(event) => openDetail(report.id, event.currentTarget)}
                >
                  Open failure report
                </Button>
              </article>
            </li>
          ))}
        </ol>
      )}
      {!restricted && selectedId !== null ? (
        <section
          className="grid gap-4 border-y border-border bg-raised px-6 py-5"
          ref={detailRef}
          id="failure-report-detail"
          aria-labelledby={detailReady ? "failure-report-detail-heading" : undefined}
          aria-label={detailReady ? undefined : "Failure report detail"}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeDetail();
          }}
        >
          {detailError === null && detail.status === "loading" ? (
            <p className="text-sm text-ink-soft" role="status">
              Loading failure report…
            </p>
          ) : null}
          {detailError !== null ? (
            <p className="text-sm text-fail" role="alert">
              {detailError}
            </p>
          ) : null}
          {detailReady ? (
            <FailureReportDetailView
              detail={detail.data}
              confirming={confirming}
              deleting={deleting}
              onRequestDelete={() => setConfirming(true)}
              onCancelDelete={() => setConfirming(false)}
              onConfirmDelete={() => void confirmDelete()}
            />
          ) : null}
          <Button intent="ghost" onClick={closeDetail}>
            Close detail
          </Button>
        </section>
      ) : null}
      {!restricted && purgeConfirming ? (
        <AlertDialog
          busy={purging}
          critical
          describedBy="failure-report-domain-purge-consequence"
          labelledBy="failure-report-domain-purge-heading"
          onClose={closePurge}
          wrapFocus
        >
          <div className="grid gap-4 p-4">
            <h3 className="text-sm font-semibold text-ink" id="failure-report-domain-purge-heading">
              Purge failure reports for {policyDomain}?
            </h3>
            <p className="text-sm text-ink-soft" id="failure-report-domain-purge-consequence">
              {FAILURE_REPORT_DOMAIN_PURGE_NOTICE}
            </p>
            <label
              className="grid gap-1 text-xs text-ink-muted"
              htmlFor="failure-report-purge-confirmation"
            >
              Type <span className="font-mono text-ink">{policyDomain}</span> to confirm
              <input
                autoComplete="off"
                className={filterControlClass}
                disabled={purging}
                id="failure-report-purge-confirmation"
                onChange={(event) => setPurgeConfirmationText(event.currentTarget.value)}
                value={purgeConfirmationText}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                intent="ghost"
                aria-disabled={purging}
                onClick={(event) => {
                  if (!purging) closeAlertDialog(event, closePurge);
                }}
                data-dialog-initial-focus
              >
                Keep domain reports
              </Button>
              <Button
                intent="destructive"
                disabled={
                  purging ||
                  !matchesFailureReportPurgeConfirmation(policyDomain, purgeConfirmationText)
                }
                onClick={() => void confirmDomainPurge()}
              >
                {purging ? "Purging…" : "Purge up to 16 failure reports"}
              </Button>
            </div>
            {purgeStatus === null ? null : (
              <p className="text-sm text-fail" role="alert">
                {purgeStatus}
              </p>
            )}
          </div>
        </AlertDialog>
      ) : null}
      {!restricted && shouldShowFailureReportPurge(reports, policyDomain, purgeHasMore) ? (
        <div
          className={calloutClass({
            tone: "fail",
            surface: "none",
            density: "compact",
            className: "grid gap-3",
          })}
        >
          <p className="text-sm text-ink-soft">{FAILURE_REPORT_DOMAIN_PURGE_NOTICE}</p>
          <Button
            intent="destructive"
            aria-haspopup="dialog"
            onClick={() => {
              setPurgeStatus(null);
              setPurgeConfirmationText("");
              setPurgeConfirming(true);
            }}
          >
            Purge failure reports for this domain
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export function shouldShowFailureReportPurge(reports, policyDomain, hasMore) {
  return isDomainOnly(policyDomain) && (reports.length > 0 || hasMore);
}

export function matchesFailureReportPurgeConfirmation(policyDomain, value) {
  return isDomainOnly(policyDomain) && value === policyDomain;
}

export function formatFailureReportPurgeStatus(purge) {
  const count = purge.purgedReportIds.length;
  const deletion =
    count === 1
      ? "1 failure report was permanently deleted."
      : `${String(count)} failure reports were permanently deleted.`;
  return `${deletion} ${
    purge.hasMore ? "More remain for this domain." : "No further bounded purge is required."
  }`;
}

export function FailureReportDetailView({
  detail,
  confirming,
  deleting,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}) {
  return (
    <article className="grid gap-4" aria-labelledby="failure-report-detail-heading">
      <h3 className="text-md font-semibold text-ink" id="failure-report-detail-heading">
        Failure report <span className="font-mono">{detail.id}</span>
      </h3>
      <p className="text-xs text-ink-muted">
        Received <Timestamp value={detail.receivedAt} />
      </p>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <DetailField label="Feedback type" value={detail.feedbackType} />
        <DetailField
          label="Authentication failure"
          value={detail.authFailure.length === 0 ? null : detail.authFailure.join(", ")}
        />
        <DetailField label="Identity alignment" value={detail.identityAlignment} />
        <DetailField label="Delivery result" value={detail.deliveryResult} />
        <DetailField label="Reported domain" value={detail.reportedDomain} />
        <DetailField label="Source" value={detail.sourceIp} />
        <DetailField label="Arrival date" value={detail.arrivalDate} />
        <DetailField label="Original envelope ID" value={detail.originalEnvelopeId} />
        <MinimizedDetailField label="Original mail from" field={detail.originalMailFrom} />
        <MinimizedDetailField label="Original recipient" field={detail.originalRecipient} />
        <DetailField label="DKIM domain" value={detail.dkimDomain} />
        <DetailField label="DKIM selector" value={detail.dkimSelector} />
        <DetailField label="DKIM identity domain" value={detail.dkimIdentityDomain} />
        <DetailField label="SPF DNS" value={detail.spfDns} />
        <DetailField label="Schema generation" value={detail.schemaGeneration} />
        <MinimizedDetailField label="Message body" field={detail.messageBody} />
        <MinimizedDetailField label="Subject" field={detail.subject} />
        <MinimizedDetailField label="Unnamed headers" field={detail.unnamedHeaders} />
      </dl>
      {confirming ? (
        <AlertDialog
          busy={deleting}
          critical
          describedBy="failure-report-delete-consequence"
          labelledBy="failure-report-delete-heading"
          onClose={onCancelDelete}
          wrapFocus
        >
          <div className="grid gap-4 p-4">
            <h4 className="text-sm font-semibold text-ink" id="failure-report-delete-heading">
              Permanently delete this failure report?
            </h4>
            <p className="text-sm text-ink-soft" id="failure-report-delete-consequence">
              {FAILURE_REPORT_DELETION_NOTICE}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                aria-disabled={deleting}
                data-dialog-initial-focus
                intent="ghost"
                onClick={(event) => {
                  if (!deleting) closeAlertDialog(event, onCancelDelete);
                }}
              >
                Keep report
              </Button>
              <Button intent="destructive" disabled={deleting} onClick={onConfirmDelete}>
                {deleting ? "Deleting…" : "Permanently delete report"}
              </Button>
            </div>
          </div>
        </AlertDialog>
      ) : null}
      <div
        className={calloutClass({
          tone: "fail",
          surface: "none",
          density: "compact",
          className: "grid gap-3",
        })}
      >
        <p className="text-sm text-ink-soft">{FAILURE_REPORT_DELETION_NOTICE}</p>
        <Button aria-haspopup="dialog" intent="destructive" onClick={onRequestDelete}>
          Delete failure report
        </Button>
      </div>
    </article>
  );
}

function DetailField({ label, value }) {
  return (
    <div className="grid min-w-0 gap-1 border-l border-border pl-3">
      <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        {label}
      </dt>
      <dd className="min-w-0 break-all font-mono text-xs text-ink">
        {typeof value === "string" && value.length > 0 ? value : "Not present"}
      </dd>
    </div>
  );
}

function MinimizedDetailField({ label, field }) {
  const value =
    field.state === "not-present"
      ? "Not present"
      : field.retainedValue === null
        ? `Redacted - ${field.reason}`
        : `Redacted - retained domain ${field.retainedValue}. ${field.reason}`;
  return <DetailField label={label} value={value} />;
}

export async function loadFailureReportDetail(
  reportId,
  request = defaultFetch,
  signal = undefined,
) {
  const path = failureReportPath(reportId);
  const response = await request(path, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${String(response.status)}.`);
  }
  const detail = sanitizeFailureReportDetail(body.data?.failureReport, reportId);
  if (detail === null) throw new Error("The failure report detail response was invalid.");
  return detail;
}

export async function deleteFailureReport(reportId, request = defaultFetch) {
  const path = failureReportPath(reportId);
  const response = await request(path, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${String(response.status)}.`);
  }
  const purge = body.data?.purge;
  if (purge?.status !== "purged" || purge.reportId !== reportId) {
    throw new Error("The failure report deletion response was invalid.");
  }
  return { status: "purged", reportId };
}

export async function purgeFailureReportsForDomain(policyDomain, request = defaultFetch) {
  if (!isDomainOnly(policyDomain)) throw new Error("A valid policy domain is required.");
  const parameters = new globalThis.URLSearchParams({ policyDomain, limit: "16" });
  const response = await request(`/api/v1/failure-reports?${parameters.toString()}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(
      body?.error?.message ?? `The failure-report purge failed with ${String(response.status)}.`,
    );
  }
  const purge = body.data?.purge;
  if (
    purge === null ||
    typeof purge !== "object" ||
    !Array.isArray(purge.purgedReportIds) ||
    purge.purgedReportIds.length > 16 ||
    purge.purgedReportIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    new Set(purge.purgedReportIds).size !== purge.purgedReportIds.length ||
    typeof purge.hasMore !== "boolean"
  ) {
    throw new Error("The failure-report purge response was invalid.");
  }
  return { purgedReportIds: [...purge.purgedReportIds], hasMore: purge.hasMore };
}

function failureReportPath(reportId) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid failure report ID is required.");
  }
  return `/api/v1/failure-reports/${String(reportId)}`;
}

function sanitizeFailureReportDetail(value, expectedId) {
  if (value === null || typeof value !== "object" || value.id !== expectedId) return null;
  if (!isDiscardedField(value.messageBody) || !isDiscardedField(value.subject)) return null;
  if (!isDiscardedField(value.unnamedHeaders)) return null;
  if (!isMinimizedAddress(value.originalMailFrom) || !isMinimizedAddress(value.originalRecipient)) {
    return null;
  }
  if (!Array.isArray(value.authFailure) || value.authFailure.some((item) => !isText(item))) {
    return null;
  }
  if (!isText(value.receivedAt) || !isText(value.feedbackType) || !isText(value.schemaGeneration)) {
    return null;
  }
  const textFields = [
    "title",
    "receivedAt",
    "feedbackType",
    "identityAlignment",
    "deliveryResult",
    "reportedDomain",
    "sourceIp",
    "arrivalDate",
    "originalEnvelopeId",
    "originalMailFromDomain",
    "originalRcptToDomain",
    "dkimDomain",
    "dkimSelector",
    "dkimIdentityDomain",
    "spfDns",
    "schemaGeneration",
  ];
  if (textFields.some((field) => value[field] != null && !isText(value[field]))) return null;
  return Object.fromEntries([
    ["id", value.id],
    ...textFields.map((field) => [field, value[field] ?? null]),
    ["authFailure", [...value.authFailure]],
    ["originalMailFrom", value.originalMailFrom],
    ["originalRecipient", value.originalRecipient],
    ["messageBody", value.messageBody],
    ["subject", value.subject],
    ["unnamedHeaders", value.unnamedHeaders],
  ]);
}

function isText(value) {
  return typeof value === "string" && value.length > 0;
}

function isDiscardedField(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.state === "redacted" &&
    value.retainedValue === null &&
    isText(value.reason)
  );
}

function isMinimizedAddress(value) {
  if (value === null || typeof value !== "object") return false;
  if (value.state === "not-present") return true;
  return (
    value.state === "redacted" &&
    isText(value.retainedValue) &&
    isDomainOnly(value.retainedValue) &&
    isText(value.reason)
  );
}

function isDomainOnly(value) {
  if (typeof value !== "string") return false;
  const domain = value.toLowerCase();
  return (
    domain.length <= 253 &&
    domain.includes(".") &&
    domain
      .split(".")
      .every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  );
}

export async function submitReportAuthenticityOverride(
  reportId,
  decision,
  reason,
  request = defaultFetch,
) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid report ID is required.");
  }
  const path = `/api/v1/reports/${String(reportId)}/authenticity-override`;
  const response = await request(
    path,
    decision === "clear"
      ? { method: "DELETE" }
      : {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision, reason }),
        },
  );
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`The authenticity override response was invalid (${String(response.status)}).`);
  }
  if (
    !response.ok ||
    body?.status !== "ok" ||
    body.data?.evidence === undefined ||
    body.data.evidence === null
  ) {
    throw new Error(
      body?.error?.message ??
        `The authenticity override request failed with ${String(response.status)}.`,
    );
  }
  return body.data.evidence;
}

export function projectAuthenticityViewFromEvidence(current, evidence) {
  const authenticity = evidence?.evidenceRecorded === true ? evidence.authenticity : null;
  if (authenticity === null || typeof authenticity !== "object") return current;
  const confidenceScore = authenticity.confidenceScore;
  const override = authenticity.override ?? null;
  const excludedByDefault = authenticity.excludedFromAnalyticsByDefault;
  return {
    ...current,
    state:
      confidenceScore === null
        ? "unknown"
        : confidenceScore >= 80
          ? "high"
          : confidenceScore >= 60
            ? "medium"
            : "low",
    label:
      confidenceScore === null
        ? authenticity.assessedAt === null
          ? "Not evaluated at receipt"
          : "Observed at receipt"
        : `${String(confidenceScore)} of 100`,
    detail: authenticity.detail ?? current.detail,
    evidenceRecorded: true,
    provenanceAvailable: authenticity.provenance !== null,
    reasons: authenticity.reasons ?? [],
    override,
    excludedFromAnalyticsByDefault: excludedByDefault,
    effectiveDisposition:
      override?.decision ??
      (excludedByDefault === null ? null : excludedByDefault ? "exclude" : "include"),
  };
}

export function RawDownloadLink({ reportId }) {
  return (
    <Button as="a" intent="outline" href={`/api/v1/reports/${String(reportId)}/raw`} download>
      <DownloadSimpleIcon aria-hidden="true" />
      Download
    </Button>
  );
}

const reportExplorerClass = "grid gap-6 text-ink max-md:min-w-0 max-md:wrap-anywhere";
const reportViewRegionClass =
  "px-6 py-5 [&_h2]:text-md [&_h2]:font-semibold [&_h2]:text-ink [&_h3]:mt-4 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:text-ink [&_h5]:mt-3 [&_h5]:font-mono [&_h5]:text-xs [&_h5]:font-medium [&_h5]:text-ink-muted [&_p]:mt-1 [&_p]:text-sm [&_p]:text-ink-soft [&_table]:mt-4 [&_table]:w-full [&_table]:border-collapse [&_caption]:sr-only [&_thead]:sticky [&_thead]:top-0 [&_thead]:bg-surface [&_tbody_tr]:border-b [&_tbody_tr]:border-border [&_th]:h-8 [&_th]:px-2 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_th]:text-ink-muted [&_td]:h-9 [&_td]:px-2 [&_td]:text-sm [&_td]:text-ink [&_ol]:mt-3 [&_ol]:grid [&_ol]:gap-3 [&_ul]:mt-3 [&_ul]:grid [&_ul]:gap-2";
const filterControlClass =
  "h-7 min-h-0 min-w-0 w-full rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = `${tableHeadClass} pl-6`;
const tableHeadLastClass = `${tableHeadClass} pr-6`;
const tableCellClass = "h-9 px-2 text-sm text-ink";
const tableCellFirstClass = `${tableCellClass} pl-6 text-left`;
const tableCellLastClass = `${tableCellClass} pr-6`;

function ReportStat({ id, label, value, note = undefined }) {
  return (
    <div className="contents" data-stat={id}>
      <StatStrip
        className="contents"
        stats={[{ label, value, ...(note === undefined ? {} : { note }) }]}
      />
    </div>
  );
}

function restrictedFailureReportMessage(failureCount) {
  if (!Number.isSafeInteger(failureCount) || failureCount < 0) {
    return "Failure report details and deletion controls are restricted to administrator roles.";
  }
  const countSummary =
    failureCount === 1
      ? "1 failure report is recorded for this domain."
      : `${formatCount(failureCount)} failure reports are recorded for this domain.`;
  return `${countSummary} Failure report details and deletion controls are restricted to administrator roles.`;
}

function deriveReportStats(
  reports,
  triageItems,
  failureReports,
  failureReportsRestricted = false,
  failureReportCount = undefined,
) {
  const reportItems = Array.isArray(reports) ? reports : null;
  const triage = Array.isArray(triageItems) ? triageItems : null;
  const failureItems = Array.isArray(failureReports) ? failureReports : null;
  const hasFailureCount = Number.isSafeInteger(failureReportCount) && failureReportCount >= 0;
  const records = reportItems?.reduce((total, report) => {
    if (!Number.isSafeInteger(report?.recordCount) || report.recordCount < 0) {
      return null;
    }
    return total === null ? null : total + report.recordCount;
  }, 0);

  return {
    ingested: reportItems === null ? "Unavailable" : formatCount(reportItems.length),
    aggregates:
      reportItems === null
        ? "Unavailable"
        : formatCount(
            reportItems.filter((report) => report?.reportType === "dmarc-aggregate").length,
          ),
    records: records === null ? "Unavailable" : formatCount(records),
    unresolved: triage === null ? "Unavailable" : formatCount(triage.length),
    failures: failureReportsRestricted
      ? hasFailureCount
        ? formatCount(failureReportCount)
        : "Restricted"
      : failureItems === null
        ? "Unavailable"
        : formatCount(failureItems.length),
  };
}

function formatCount(value) {
  return new Intl.NumberFormat("en").format(value);
}
