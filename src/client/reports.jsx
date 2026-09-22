import {
  StatStrip,
  StatusWord,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Button as UiButton,
} from "@m7kni/ui";
import { DownloadSimpleIcon, UploadSimpleIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import {
  AlignmentBreakdownView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from "../features/reports/views.js";
import { defaultFetch } from "../shared/fetcher.ts";
import { formatOperatorTimestamp, Timestamp } from "./presentation.jsx";
import ReportCharts from "./report-charts.jsx";
import { calloutClass } from "./shell-primitives.jsx";

const reportTabs = [
  { id: "reports", label: "Ingested reports" },
  { id: "alignment", label: "Alignment & volume" },
  { id: "triage", label: "Needs triage" },
];

function Button({ as = "button", intent = "primary", children, ...props }) {
  const variant =
    intent === "primary"
      ? "default"
      : intent === "danger"
        ? "destructive"
        : intent === "secondary"
          ? "outline"
          : intent;
  if (as === "a") {
    const { href, download, ...buttonProps } = props;
    return (
      <UiButton
        {...buttonProps}
        nativeButton={false}
        render={<a download={download} href={href} />}
        size="sm"
        variant={variant}
      >
        {children}
      </UiButton>
    );
  }
  return (
    <UiButton size="sm" type="button" variant={variant} {...props}>
      {children}
    </UiButton>
  );
}

function Panel({ as: Element = "section", className = "", children, ...props }) {
  return (
    <Element className={`border-y border-border bg-surface ${className}`.trim()} {...props}>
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
  policyDomain,
  filters,
  reports,
  failureReports,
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
  reportIndex = { status: "idle" },
  onRetryReportIndex = undefined,
  evidenceAvailability = "available",
  request = defaultFetch,
}) {
  const [activeTab, setActiveTab] = useState("reports");
  const [authenticityOverrideResults, setAuthenticityOverrideResults] = useState({});
  const [authenticityViews, setAuthenticityViews] = useState({});
  const [reportEvidenceState, setReportEvidenceState] = useState({ state: "idle" });
  const reportEvidenceRequestSequence = useRef(0);
  const reportEvidenceRef = useRef(null);
  const reportEvidenceTriggerRef = useRef(null);
  const [visibleFailureReports, setVisibleFailureReports] = useState(failureReports);
  useEffect(() => setVisibleFailureReports(failureReports), [failureReports]);
  useEffect(() => {
    if (reportEvidenceState.state !== "idle") reportEvidenceRef.current?.focus();
  }, [reportEvidenceState.state]);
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
  const reviewReportEvidence = async (report, trigger) => {
    const sequence = reportEvidenceRequestSequence.current + 1;
    reportEvidenceRequestSequence.current = sequence;
    reportEvidenceTriggerRef.current = trigger;
    setReportEvidenceState({ state: "loading", reportId: report.id });
    try {
      const [summary, evidence] = await Promise.all([
        loadReportSummary(report.id, request),
        loadReportEvidence(report.id, request),
      ]);
      if (reportEvidenceRequestSequence.current === sequence) {
        setReportEvidenceState({ state: "ready", reportId: report.id, summary, evidence });
      }
    } catch (error) {
      if (reportEvidenceRequestSequence.current !== sequence) return;
      setReportEvidenceState({
        state: "error",
        reportId: report.id,
        detail: error instanceof Error ? error.message : "Receipt evidence could not be loaded.",
      });
    }
  };
  const closeReportEvidence = () => {
    reportEvidenceRequestSequence.current += 1;
    setReportEvidenceState({ state: "idle" });
    reportEvidenceTriggerRef.current?.focus();
  };
  const stats = deriveReportStats(reports, triageItems, visibleFailureReports);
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
            setActiveTab("reports");
            globalThis.document
              ?.getElementById("report-import-heading")
              ?.scrollIntoView({ block: "start" });
          }}
        >
          <UploadSimpleIcon aria-hidden="true" />
          Import reports
        </Button>
      </header>

      <section
        aria-label="Report count meanings"
        className="grid gap-3"
        data-point-of-use-explanation="report-counts"
      >
        <div
          aria-label="Report statistics"
          className="grid divide-x divide-border border-b border-border bg-surface sm:grid-cols-2 xl:grid-cols-5"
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
          <ReportStat id="failures" label="Failure reports shown" value={stats.failures} />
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
            authentication and is kept separate from aggregate reporting totals.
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
        <ReportIndexCoverage
          state={reportIndex}
          onRetry={onRetryReportIndex ?? reportIndex.retry}
        />
      </section>

      <Tabs className="min-w-0 flex-col" value={activeTab} onValueChange={setActiveTab}>
        <TabsList
          aria-label="Report views"
          className="h-7 w-full justify-start overflow-x-auto border-b border-border"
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
              onReprocess={onReprocess}
              reprocessingReportId={reprocessingReportId}
              reprocessResults={reprocessResults}
              onReviewEvidence={reviewReportEvidence}
              reviewingEvidenceReportId={
                reportEvidenceState.state === "idle" ? null : reportEvidenceState.reportId
              }
              onAuthenticityOverride={applyAuthenticityOverride}
              authenticityOverrideResults={authenticityOverrideResults}
            />
            <EvidenceAvailabilityNotice availability={evidenceAvailability} />
            {reportEvidenceState.state === "idle" ? null : (
              <ReportEvidenceDetail
                ref={reportEvidenceRef}
                evidenceState={reportEvidenceState}
                onClose={closeReportEvidence}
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
            <EvidenceAvailabilityNotice availability={evidenceAvailability} />
            {alignment.totalMessages === 0 && sourceVolume.rows.length === 0 ? (
              <EmptyState title="No DMARC aggregate report volume yet">
                Alignment and sending-source rankings appear after parsed DMARC aggregate report
                rows are available for this domain. Other report types do not populate these views.
              </EmptyState>
            ) : (
              <>
                <ReportCharts alignment={alignment} sourceVolume={sourceVolume} />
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
                does not mark it as valid.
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
                privacy={failureReportPrivacy}
                policyDomain={policyDomain}
                request={request}
                onDeleted={(reportId) => {
                  setVisibleFailureReports((current) =>
                    current.filter((report) => report.id !== reportId),
                  );
                }}
                onPurged={(reportIds) => {
                  const purged = new Set(reportIds);
                  setVisibleFailureReports((current) =>
                    current.filter((report) => !purged.has(report.id)),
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
  onReprocess,
  onReviewEvidence,
  reviewingEvidenceReportId = null,
  onAuthenticityOverride,
  authenticityOverrideResults = {},
  reprocessingReportId = null,
  reprocessResults = {},
}) {
  return (
    <section
      aria-labelledby="report-browser-heading"
      aria-label="Ingested reports"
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
          <p className="text-xs text-ink-muted">Newest reports matching the selected filters.</p>
        </div>
        <form
          className="grid items-end gap-3 md:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_1fr_auto]"
          role="search"
          aria-label="Filter reports"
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
          <Button intent="secondary" type="submit">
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
          className="w-full max-w-full overflow-x-auto"
          tabIndex={0}
          role="region"
          aria-label="Scrollable report table"
        >
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">Ingested reports, newest first</caption>
            <thead className="sticky top-0 bg-surface">
              <tr>
                <th className={tableHeadFirstClass} scope="col">
                  Reporter
                </th>
                <th className={tableHeadClass} scope="col">
                  Range
                </th>
                <th className={tableHeadClass} scope="col">
                  Type
                </th>
                <th className={`${tableHeadClass} text-right`} scope="col">
                  Records
                </th>
                <th className={tableHeadClass} scope="col">
                  Status
                </th>
                <th className={tableHeadLastClass} scope="col">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {reports.map((report) => (
                <CompactReportRows
                  key={report.id}
                  report={report}
                  onReprocess={onReprocess}
                  onReviewEvidence={onReviewEvidence}
                  reviewingEvidence={reviewingEvidenceReportId === report.id}
                  onAuthenticityOverride={onAuthenticityOverride}
                  authenticityOverrideResult={authenticityOverrideResults[report.id]}
                  reprocessingReportId={reprocessingReportId}
                  reprocessResult={reprocessResults[report.id]}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function CompactReportRows({
  report,
  onReprocess,
  onReviewEvidence,
  reviewingEvidence,
  onAuthenticityOverride,
  authenticityOverrideResult,
  reprocessingReportId,
  reprocessResult,
}) {
  const warnings = Array.isArray(report.warnings?.items) ? report.warnings.items : [];
  const authenticityReasons = Array.isArray(report.authenticity?.reasons)
    ? report.authenticity.reasons
    : [];
  const canReprocess =
    typeof onReprocess === "function" &&
    typeof report.archive?.objectKey === "string" &&
    report.archive.objectKey.length > 0;
  const rowStatus = reportRowStatus(report);
  return (
    <>
      <tr className="border-b border-border hover:bg-hover" data-report-row={report.id}>
        <th className={tableCellFirstClass} scope="row">
          <span className="font-mono font-medium text-ink">
            {report.reporterName ?? "Unknown reporter"}
          </span>
        </th>
        <td className={`${tableCellClass} font-mono text-xs text-ink-muted`}>
          {compactReportRange(report.periodStart, report.periodEnd)}
        </td>
        <td className={tableCellClass}>{reportTypeLabel(report.reportType)}</td>
        <td className={`${tableCellClass} text-right font-mono tabular-nums`}>
          {new Intl.NumberFormat("en").format(report.recordCount)}
        </td>
        <td className={tableCellClass}>
          <ReportRowStatus presentation={rowStatus} />
        </td>
        <td className={tableCellLastClass}>
          <div className="flex flex-wrap gap-2">
            {report.archive?.state === "available" && report.archive.downloadHref !== null ? (
              <Button as="a" intent="secondary" href={report.archive.downloadHref} download>
                <DownloadSimpleIcon aria-hidden="true" /> Download
              </Button>
            ) : null}
            {canReprocess ? (
              <Button
                intent="secondary"
                disabled={reprocessingReportId !== null}
                onClick={() => onReprocess(report)}
              >
                {reprocessingReportId === report.id ? "Queueing…" : "Reprocess"}
              </Button>
            ) : null}
            {typeof onReviewEvidence === "function" ? (
              <Button
                intent="secondary"
                aria-controls="report-evidence-detail"
                aria-expanded={reviewingEvidence}
                onClick={(event) => onReviewEvidence(report, event.currentTarget)}
              >
                Receipt evidence
              </Button>
            ) : null}
          </div>
        </td>
      </tr>
      <tr className="border-b border-border bg-canvas">
        <td className="p-0" colSpan={6}>
          <details>
            <summary className="cursor-pointer px-6 py-2 text-xs font-medium text-ink-soft">
              {warningSummary(report.warnings)} · report details
            </summary>
            <div className="grid gap-5 border-t border-border px-6 py-4 lg:grid-cols-3">
              <div>
                <h3>Parse warnings</h3>
                {warnings.length === 0 ? (
                  <p>{report.warnings?.detail ?? "No parse warnings were recorded."}</p>
                ) : (
                  <ul>
                    {warnings.map((warning, index) => (
                      <li key={`${warning.code}:${warning.path ?? ""}:${String(index)}`}>
                        <strong>{warning.code}: </strong>
                        {warning.message}
                        {warning.path === null ? "" : ` (${warning.path})`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h3>Authenticity</h3>
                <p>{report.authenticity?.detail ?? "No authenticity detail is available."}</p>
                {authenticityReasons.length === 0 ? null : (
                  <ul>
                    {authenticityReasons.map((reason, index) => (
                      <li key={`${reason.code}:${String(index)}`}>
                        <strong>{reason.signal}: </strong>
                        {reason.detail}
                      </li>
                    ))}
                  </ul>
                )}
                <AuthenticityOverrideDetail
                  report={report}
                  onAuthenticityOverride={onAuthenticityOverride}
                  result={authenticityOverrideResult}
                />
              </div>
              <div>
                <h3>Archive</h3>
                <p>{report.archive?.detail ?? "Archive state is unavailable."}</p>
                <CompactReprocessResult result={reprocessResult} />
              </div>
            </div>
          </details>
        </td>
      </tr>
    </>
  );
}

function AuthenticityOverrideDetail({ report, onAuthenticityOverride, result }) {
  const authenticity = report.authenticity;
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
      onSubmit={(event) => {
        event.preventDefault();
        const decision = event.nativeEvent?.submitter?.value;
        const reason = new globalThis.FormData(event.currentTarget).get("reason");
        if (
          (decision === "include" || decision === "exclude") &&
          typeof reason === "string" &&
          reason.trim() !== ""
        ) {
          onAuthenticityOverride(report, decision, reason.trim());
        }
      }}
    >
      <label className="grid gap-1 text-xs text-ink-muted">
        Operator reason
        <textarea
          className="min-h-16 rounded-sm border border-border-strong bg-raised px-3 py-2 text-sm text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          name="reason"
          required
          maxLength={1000}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button intent="secondary" type="submit" name="decision" value="include">
          Include in future analytics
        </Button>
        <Button intent="secondary" type="submit" name="decision" value="exclude">
          Exclude from future analytics
        </Button>
        {authenticity.override === null || authenticity.override === undefined ? null : (
          <Button intent="secondary" onClick={() => onAuthenticityOverride(report, "clear", "")}>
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
  return `${start} - ${end}`;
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
  if (presentation.status === null) {
    return (
      <span className="inline-flex items-baseline gap-2" data-v2-status-word="report">
        <span className="font-mono text-[11.5px] font-semibold tracking-[0.04em] text-ink-muted">
          ○ UNKNOWN
        </span>
        <span className="text-xs text-ink-muted">{presentation.note}</span>
      </span>
    );
  }
  return (
    <StatusWord
      data-v2-status-word="report"
      note={presentation.note}
      status={presentation.status}
    />
  );
}

export const FAILURE_REPORT_DELETION_NOTICE =
  "Permanently deletes this failure report's report row, minimized failure detail, warnings, authenticity evidence, override history, replay state, any triage rows for the same archived object, and the raw archived object. It retains only a content-free purge tombstone. Other reports and archived objects are not removed.";

export const FAILURE_REPORT_DOMAIN_PURGE_NOTICE =
  "Permanently deletes up to 16 failure reports for this policy domain per request. Each deletion removes the same raw and derived data as single-report deletion. Reports for other policy domains are not removed; repeat only when the result says more remain.";

export function ReportIndexCoverage({ state, onRetry = undefined }) {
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
            <Button aria-label="Retry loading report archive index" onClick={onRetry}>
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
            <Button aria-label="Retry loading report archive index" onClick={onRetry}>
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
      Report archive index: {String(reports.length)} newest summaries loaded for this domain.{" "}
      {nextCursor === null
        ? "This is the final page."
        : "More summaries are available through the next archive-index page."}
    </p>
  );
}

export function ReportEvidenceDetail({ ref, evidenceState, onClose }) {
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
      <Button intent="ghost" onClick={onClose}>
        Close receipt evidence
      </Button>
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
  const authenticity = evidence.authenticity;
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
      {evidence.warnings.length === 0 ? (
        <p>No parser warnings were recorded.</p>
      ) : (
        <ol
          aria-label="Parser warnings recorded at receipt"
          className="grid list-decimal gap-2 pl-5 text-sm text-ink-soft"
        >
          {evidence.warnings.map((warning, index) => (
            <li key={`${warning.code}-${String(index)}`}>
              <strong>{warning.code}: </strong>
              {warning.message}
              {warning.path === null ? "" : ` (${warning.path})`}
            </li>
          ))}
        </ol>
      )}
      {authenticity.reasons.length === 0 ? (
        <p>No authenticity reasons were recorded.</p>
      ) : (
        <ol
          aria-label="Authenticity reasons recorded at receipt"
          className="grid list-decimal gap-2 pl-5 text-sm text-ink-soft"
        >
          {authenticity.reasons.map((reason, index) => (
            <li key={`${reason.code}-${String(index)}`}>
              <strong>
                {reason.code} · {reason.signal}:{" "}
              </strong>
              {reason.detail}
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

export async function loadReportEvidence(reportId, request = defaultFetch) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid report ID is required.");
  }
  const response = await request(`/api/v1/reports/${String(reportId)}/evidence`, {
    headers: { accept: "application/json" },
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

export async function loadReportSummary(reportId, request = defaultFetch) {
  if (!Number.isSafeInteger(reportId) || reportId < 1) {
    throw new Error("A valid report ID is required.");
  }
  const response = await request(`/api/v1/reports/${String(reportId)}`, {
    headers: { accept: "application/json" },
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
  privacy,
  policyDomain,
  request = defaultFetch,
  onDeleted,
  onPurged = () => {},
}) {
  const [selectedId, setSelectedId] = useState(null);
  const [detailState, setDetailState] = useState({ state: "idle" });
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletionStatus, setDeletionStatus] = useState(null);
  const [purgeConfirming, setPurgeConfirming] = useState(false);
  const [purgeConfirmationText, setPurgeConfirmationText] = useState("");
  const [purging, setPurging] = useState(false);
  const [purgeStatus, setPurgeStatus] = useState(null);
  const [purgeHasMore, setPurgeHasMore] = useState(false);
  const detailRef = useRef(null);
  const confirmationRef = useRef(null);
  const purgeConfirmationRef = useRef(null);
  const deletionStatusRef = useRef(null);
  const triggerRef = useRef(null);
  const requestSequence = useRef(0);

  useEffect(() => {
    if (detailState.state === "ready") detailRef.current?.focus();
  }, [detailState.state]);

  useEffect(() => {
    if (confirming) confirmationRef.current?.focus();
  }, [confirming]);

  useEffect(() => {
    if (purgeConfirming) purgeConfirmationRef.current?.focus();
  }, [purgeConfirming]);

  useEffect(() => {
    if (deletionStatus !== null) deletionStatusRef.current?.focus();
  }, [deletionStatus]);

  const closeDetail = () => {
    requestSequence.current += 1;
    setSelectedId(null);
    setDetailState({ state: "idle" });
    setConfirming(false);
    triggerRef.current?.focus();
  };

  const openDetail = async (reportId, trigger) => {
    const sequence = requestSequence.current + 1;
    requestSequence.current = sequence;
    triggerRef.current = trigger;
    setSelectedId(reportId);
    setConfirming(false);
    setDeletionStatus(null);
    setDetailState({ state: "loading" });
    try {
      const detail = await loadFailureReportDetail(reportId, request);
      if (requestSequence.current === sequence) setDetailState({ state: "ready", detail });
    } catch (error) {
      if (requestSequence.current !== sequence) return;
      setDetailState({
        state: "error",
        detail:
          error instanceof Error ? error.message : "The failure report detail could not be loaded.",
      });
    }
  };

  const confirmDelete = async () => {
    if (selectedId === null || deleting) return;
    setDeleting(true);
    try {
      await deleteFailureReport(selectedId, request);
      const deletedId = selectedId;
      requestSequence.current += 1;
      setSelectedId(null);
      setDetailState({ state: "idle" });
      setConfirming(false);
      setDeletionStatus(
        `Failure report ${String(deletedId)} was permanently deleted. Other reports and archived objects were left unchanged.`,
      );
      onDeleted(deletedId);
    } catch (error) {
      setDetailState({
        state: "error",
        detail: error instanceof Error ? error.message : "The failure report could not be deleted.",
      });
      setConfirming(false);
    } finally {
      setDeleting(false);
    }
  };

  const confirmDomainPurge = async () => {
    if (purging) return;
    setPurging(true);
    try {
      const purge = await purgeFailureReportsForDomain(policyDomain, request);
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
      {purgeStatus === null ? null : (
        <p
          className={calloutClass({
            surface: "none",
            density: "tight",
            className: "text-sm text-ink-soft",
          })}
          role="status"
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
      {reports.length === 0 ? (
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
                  onClick={(event) => void openDetail(report.id, event.currentTarget)}
                >
                  Open failure report
                </Button>
              </article>
            </li>
          ))}
        </ol>
      )}
      {selectedId === null ? null : (
        <section
          className="grid gap-4 border-y border-border bg-raised px-6 py-5"
          ref={detailRef}
          id="failure-report-detail"
          aria-labelledby="failure-report-detail-heading"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeDetail();
          }}
        >
          {detailState.state === "loading" ? (
            <p className="text-sm text-ink-soft" role="status">
              Loading failure report…
            </p>
          ) : null}
          {detailState.state === "error" ? (
            <p className="text-sm text-fail" role="alert">
              {detailState.detail}
            </p>
          ) : null}
          {detailState.state === "ready" ? (
            <FailureReportDetailView
              detail={detailState.detail}
              confirming={confirming}
              deleting={deleting}
              confirmationRef={confirmationRef}
              onRequestDelete={() => setConfirming(true)}
              onCancelDelete={() => {
                setConfirming(false);
                detailRef.current?.focus();
              }}
              onConfirmDelete={() => void confirmDelete()}
            />
          ) : null}
          <Button intent="ghost" onClick={closeDetail}>
            Close detail
          </Button>
        </section>
      )}
      {!shouldShowFailureReportPurge(
        reports,
        policyDomain,
        purgeHasMore,
      ) ? null : purgeConfirming ? (
        <div
          ref={purgeConfirmationRef}
          tabIndex={-1}
          className="grid gap-4 border border-fail bg-raised p-4"
          role="alertdialog"
          aria-labelledby="failure-report-domain-purge-heading"
          aria-describedby="failure-report-domain-purge-consequence"
        >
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
              id="failure-report-purge-confirmation"
              onChange={(event) => setPurgeConfirmationText(event.currentTarget.value)}
              value={purgeConfirmationText}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              intent="ghost"
              onClick={() => {
                setPurgeConfirming(false);
                setPurgeConfirmationText("");
              }}
            >
              Keep domain reports
            </Button>
            <Button
              intent="danger"
              disabled={
                purging ||
                !matchesFailureReportPurgeConfirmation(policyDomain, purgeConfirmationText)
              }
              onClick={() => void confirmDomainPurge()}
            >
              {purging ? "Purging…" : "Purge up to 16 failure reports"}
            </Button>
          </div>
        </div>
      ) : (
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
            intent="danger"
            onClick={() => {
              setPurgeConfirmationText("");
              setPurgeConfirming(true);
            }}
          >
            Purge failure reports for this domain
          </Button>
        </div>
      )}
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
  confirmationRef,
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
        <div
          ref={confirmationRef}
          tabIndex={-1}
          className="grid gap-4 border border-fail bg-surface p-4"
          role="alertdialog"
          aria-labelledby="failure-report-delete-heading"
          aria-describedby="failure-report-delete-consequence"
        >
          <h4 className="text-sm font-semibold text-ink" id="failure-report-delete-heading">
            Permanently delete this failure report?
          </h4>
          <p className="text-sm text-ink-soft" id="failure-report-delete-consequence">
            {FAILURE_REPORT_DELETION_NOTICE}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button intent="ghost" onClick={onCancelDelete}>
              Keep report
            </Button>
            <Button intent="danger" disabled={deleting} onClick={onConfirmDelete}>
              {deleting ? "Deleting…" : "Permanently delete report"}
            </Button>
          </div>
        </div>
      ) : (
        <div
          className={calloutClass({
            tone: "fail",
            surface: "none",
            density: "compact",
            className: "grid gap-3",
          })}
        >
          <p className="text-sm text-ink-soft">{FAILURE_REPORT_DELETION_NOTICE}</p>
          <Button intent="danger" onClick={onRequestDelete}>
            Delete failure report
          </Button>
        </div>
      )}
    </article>
  );
}

function DetailField({ label, value }) {
  return (
    <div className="grid gap-1 border-l border-border pl-3">
      <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        {label}
      </dt>
      <dd className="font-mono text-xs text-ink">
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

export async function loadFailureReportDetail(reportId, request = defaultFetch) {
  const path = failureReportPath(reportId);
  const response = await request(path, { headers: { accept: "application/json" } });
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
    <Button as="a" intent="secondary" href={`/api/v1/reports/${String(reportId)}/raw`} download>
      <DownloadSimpleIcon aria-hidden="true" />
      Download
    </Button>
  );
}

const reportExplorerClass = "grid gap-6 text-ink";
const reportViewRegionClass =
  "px-6 py-5 [&_h2]:text-md [&_h2]:font-semibold [&_h2]:text-ink [&_h3]:mt-4 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:text-ink [&_h5]:mt-3 [&_h5]:font-mono [&_h5]:text-xs [&_h5]:font-medium [&_h5]:text-ink-muted [&_p]:mt-1 [&_p]:text-sm [&_p]:text-ink-soft [&_table]:mt-4 [&_table]:w-full [&_table]:border-collapse [&_caption]:sr-only [&_thead]:sticky [&_thead]:top-0 [&_thead]:bg-surface [&_tbody_tr]:border-b [&_tbody_tr]:border-border [&_th]:h-8 [&_th]:px-2 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_th]:text-ink-muted [&_td]:h-9 [&_td]:px-2 [&_td]:text-sm [&_td]:text-ink [&_ol]:mt-3 [&_ol]:grid [&_ol]:gap-3 [&_ul]:mt-3 [&_ul]:grid [&_ul]:gap-2";
const filterControlClass =
  "h-7 rounded-sm border border-border-strong bg-raised px-2 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableHeadFirstClass = `${tableHeadClass} pl-6`;
const tableHeadLastClass = `${tableHeadClass} pr-6`;
const tableCellClass = "h-9 px-2 text-sm text-ink";
const tableCellFirstClass = `${tableCellClass} pl-6 text-left`;
const tableCellLastClass = `${tableCellClass} pr-6`;

function ReportStat({ id, label, value }) {
  return (
    <div className="contents" data-stat={id}>
      <StatStrip className="contents" stats={[{ label, value }]} />
    </div>
  );
}

function deriveReportStats(reports, triageItems, failureReports) {
  const reportItems = Array.isArray(reports) ? reports : null;
  const triage = Array.isArray(triageItems) ? triageItems : null;
  const failureItems = Array.isArray(failureReports) ? failureReports : null;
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
    failures: failureItems === null ? "Unavailable" : formatCount(failureItems.length),
  };
}

function formatCount(value) {
  return new Intl.NumberFormat("en").format(value);
}
