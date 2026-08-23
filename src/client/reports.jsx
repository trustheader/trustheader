import { Download, Upload } from "lucide-react";
import { useState } from "react";
import {
  AlignmentBreakdownView,
  FailureReportsView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from "../features/reports/views.js";
import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  Explanation,
  Panel,
  StatCard,
  TabPanel,
  Tabs,
} from "./design-system.jsx";

const reportTabs = [
  { id: "reports", label: "Ingested reports" },
  { id: "alignment", label: "Alignment & volume" },
  { id: "triage", label: "Needs triage" },
];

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
  request = defaultFetch,
}) {
  const [activeTab, setActiveTab] = useState("reports");
  const [authenticityOverrideResults, setAuthenticityOverrideResults] = useState({});
  const [authenticityViews, setAuthenticityViews] = useState({});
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
  const stats = deriveReportStats(reports, triageItems, failureReports);
  return (
    <div data-feature="reports-page" data-screen="reports">
      <header
        className="page-heading page-heading-with-action reports-heading"
        data-section="reports-header"
      >
        <div>
          <h1>Reports</h1>
          <p>
            Ingested reports, count-weighted alignment, and anything still waiting on triage, for{" "}
            {policyDomain}.
          </p>
        </div>
        <Button
          intent="primary"
          onClick={() => {
            setActiveTab("reports");
            globalThis.document
              ?.getElementById("report-import-heading")
              ?.scrollIntoView({ block: "start" });
          }}
        >
          <Upload aria-hidden="true" size={16} />
          Import reports
        </Button>
      </header>

      <section aria-label="Report count meanings" data-point-of-use-explanation="report-counts">
        <div className="reports-stat-grid" data-section="report-stats" style={statGrid}>
          <div data-stat="ingested">
            <StatCard label="Reports shown" value={stats.ingested} />
          </div>
          <div data-stat="records">
            <StatCard label="Records processed" value={stats.records} />
          </div>
          <div data-stat="unresolved">
            <StatCard label="Unresolved payloads" value={stats.unresolved} />
          </div>
          <div data-stat="failures">
            <StatCard label="Failure reports shown" value={stats.failures} />
          </div>
        </div>
        <Explanation id="report-counts-explanation" summary="What these report counts mean">
          <p>
            Reports shown counts report files for this domain; records processed counts the sending
            observations inside them. An unresolved payload arrived but could not yet contribute
            evidence. A failure report describes one delivery that failed authentication and is kept
            separate from aggregate reporting totals.
          </p>
        </Explanation>
      </section>

      <Tabs label="Report views" tabs={reportTabs} activeId={activeTab} onChange={setActiveTab} />

      <TabPanel id="reports" activeId={activeTab}>
        <div style={sectionStack}>
          <Panel data-panel="report-import">
            <ReportImportView
              policyDomain={policyDomain}
              outcomes={importOutcomes}
              busy={importBusy}
              onFiles={onImportFiles}
            />
          </Panel>
          <Panel as="div" variant="flush" data-panel="ingested-reports">
            <ReportBrowserView
              section="reports"
              filters={filters}
              reports={displayedReports}
              triageItems={triageItems}
              onReprocess={onReprocess}
              reprocessingReportId={reprocessingReportId}
              reprocessResults={reprocessResults}
              onAuthenticityOverride={applyAuthenticityOverride}
              authenticityOverrideResults={authenticityOverrideResults}
            />
            {reports.length === 0 ? (
              <EmptyState title="No reports yet for the selected filters">
                Ingested reports will appear here once report files arrive for this domain.
              </EmptyState>
            ) : null}
          </Panel>
        </div>
      </TabPanel>

      <TabPanel id="alignment" activeId={activeTab}>
        <div
          aria-label="Domain alignment meanings"
          data-point-of-use-explanation="domain-alignment"
          role="region"
          style={sectionStack}
        >
          <Explanation id="alignment-explanation" summary="What alignment means for this domain">
            <p>
              A message is aligned when the domain authenticated by the sender matches the domain
              visible to the recipient. Aligned volume supports enforcement; unaligned volume
              identifies sending sources to investigate before tightening policy.
            </p>
          </Explanation>
          {alignment.totalMessages === 0 && sourceVolume.rows.length === 0 ? (
            <EmptyState title="No report volume yet">
              Alignment and sending-source rankings appear after parsed report rows are available
              for this domain.
            </EmptyState>
          ) : (
            <>
              <Panel data-panel="alignment-breakdown">
                <AlignmentBreakdownView projection={alignment} />
              </Panel>
              <Panel variant="flush" data-panel="source-volume">
                <SourceVolumeView projection={sourceVolume} />
              </Panel>
            </>
          )}
        </div>
      </TabPanel>

      <TabPanel id="triage" activeId={activeTab}>
        <div
          aria-label="Report triage meanings"
          data-point-of-use-explanation="report-triage"
          role="region"
          style={sectionStack}
        >
          <Explanation id="triage-explanation" summary="Why a payload needs triage">
            <p>
              Triage contains arrivals that could not become trusted evidence for this domain.
              Reprocess only after the format or authenticity concern is understood; doing so asks
              the pipeline to evaluate the archived payload again and does not mark it as valid.
            </p>
          </Explanation>
          <Panel as="div" variant="flush" data-panel="triage-items">
            {triageItems.length === 0 ? (
              <EmptyState title="Nothing to triage">
                Unknown and unparsed payloads will appear here when they need operator attention.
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
          <Panel>
            <FailureReportsView reports={failureReports} />
            <p style={{ color: "var(--color-ink-faint)" }}>
              {failureReportPrivacy.retained} {failureReportPrivacy.discarded}{" "}
              {failureReportPrivacy.rawArchive}
            </p>
          </Panel>
        </div>
      </TabPanel>
    </div>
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
    <Button as="a" intent="ghost" href={`/api/v1/reports/${String(reportId)}/raw`} download>
      <Download aria-hidden="true" size={15} />
      Download
    </Button>
  );
}

const sectionStack = {
  display: "grid",
  gap: "var(--space-6)",
  marginTop: "var(--space-6)",
};

const statGrid = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
  gap: "var(--space-4)",
  marginBottom: "var(--space-7)",
};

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
    records: records === null ? "Unavailable" : formatCount(records),
    unresolved: triage === null ? "Unavailable" : formatCount(triage.length),
    failures: failureItems === null ? "Unavailable" : formatCount(failureItems.length),
  };
}

function formatCount(value) {
  return new Intl.NumberFormat("en").format(value);
}
