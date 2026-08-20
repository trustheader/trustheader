import { useState } from 'react';
import { Download, Upload } from 'lucide-react';

import {
  AlignmentBreakdownView,
  FailureReportsView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from '../features/reports/views.js';
import {
  Button,
  EmptyState,
  Panel,
  StatCard,
  TabPanel,
  Tabs,
} from './design-system.jsx';

const reportTabs = [
  { id: 'reports', label: 'Ingested reports' },
  { id: 'alignment', label: 'Alignment & volume' },
  { id: 'triage', label: 'Needs triage' },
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
}) {
  const [activeTab, setActiveTab] = useState('reports');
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
            Ingested reports, count-weighted alignment, and anything still
            waiting on triage, for {policyDomain}.
          </p>
        </div>
        <Button
          intent="primary"
          onClick={() => {
            setActiveTab('reports');
            globalThis.document
              ?.getElementById('report-import-heading')
              ?.scrollIntoView({ block: 'start' });
          }}
        >
          <Upload aria-hidden="true" size={16} />
          Import reports
        </Button>
      </header>

      <div
        className="reports-stat-grid"
        data-section="report-stats"
        style={statGrid}
      >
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

      <Tabs
        label="Report views"
        tabs={reportTabs}
        activeId={activeTab}
        onChange={setActiveTab}
      />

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
              reports={reports}
              triageItems={triageItems}
              onReprocess={onReprocess}
              reprocessingReportId={reprocessingReportId}
              reprocessResults={reprocessResults}
            />
            {reports.length === 0 ? (
              <EmptyState title="No reports yet for the selected filters">
                Ingested reports will appear here once report files arrive for
                this domain.
              </EmptyState>
            ) : null}
          </Panel>
        </div>
      </TabPanel>

      <TabPanel id="alignment" activeId={activeTab}>
        <div style={sectionStack}>
          {alignment.totalMessages === 0 && sourceVolume.rows.length === 0 ? (
            <EmptyState title="No report volume yet">
              Alignment and sending-source rankings appear after parsed report
              rows are available for this domain.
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
        <div style={sectionStack}>
          <Panel as="div" variant="flush" data-panel="triage-items">
            {triageItems.length === 0 ? (
              <EmptyState title="Nothing to triage">
                Unknown and unparsed payloads will appear here when they need
                operator attention.
              </EmptyState>
            ) : (
              <ReportBrowserView
                section="triage"
                filters={filters}
                reports={reports}
                triageItems={triageItems}
                onReprocess={onReprocess}
                reprocessingReportId={reprocessingReportId}
                reprocessResults={reprocessResults}
              />
            )}
          </Panel>
          <Panel>
            <FailureReportsView reports={failureReports} />
            <p style={{ color: 'var(--color-ink-faint)' }}>
              {failureReportPrivacy.retained} {failureReportPrivacy.discarded}{' '}
              {failureReportPrivacy.rawArchive}
            </p>
          </Panel>
        </div>
      </TabPanel>
    </div>
  );
}

export function RawDownloadLink({ reportId }) {
  return (
    <Button
      as="a"
      intent="ghost"
      href={`/api/v1/reports/${String(reportId)}/raw`}
      download
    >
      <Download aria-hidden="true" size={15} />
      Download
    </Button>
  );
}

const sectionStack = {
  display: 'grid',
  gap: 'var(--space-6)',
  marginTop: 'var(--space-6)',
};

const statGrid = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
  gap: 'var(--space-4)',
  marginBottom: 'var(--space-7)',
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
    ingested:
      reportItems === null ? 'Unavailable' : formatCount(reportItems.length),
    records: records === null ? 'Unavailable' : formatCount(records),
    unresolved: triage === null ? 'Unavailable' : formatCount(triage.length),
    failures:
      failureItems === null ? 'Unavailable' : formatCount(failureItems.length),
  };
}

function formatCount(value) {
  return new Intl.NumberFormat('en').format(value);
}
