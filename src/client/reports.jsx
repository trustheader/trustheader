import { useState } from 'react';
import { Download, Upload } from 'lucide-react';

import {
  AlignmentBreakdownView,
  ReportBrowserView,
  ReportImportView,
  SourceVolumeView,
} from '../features/reports/views.js';
import { Button, EmptyState, Panel, TabPanel, Tabs } from './design-system.jsx';

const reportTabs = [
  { id: 'reports', label: 'Reports' },
  { id: 'alignment', label: 'Alignment & volume' },
  { id: 'triage', label: 'Needs triage' },
];

export default function ReportsPage({
  policyDomain,
  filters,
  reports,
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
  return (
    <div data-feature="reports-page">
      <header
        className="page-heading page-heading-with-action"
        style={{ marginBottom: 'var(--space-6)' }}
      >
        <div>
          <p className="eyebrow">Aggregate &amp; failure reports</p>
          <h1>Reports for {policyDomain}</h1>
          <p>
            Browse retained reports, inspect authentication alignment, and
            retrieve the original archived evidence.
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

      <Tabs
        label="Report views"
        tabs={reportTabs}
        activeId={activeTab}
        onChange={setActiveTab}
      />

      <TabPanel id="reports" activeId={activeTab}>
        <div style={sectionStack}>
          <Panel>
            <ReportImportView
              policyDomain={policyDomain}
              outcomes={importOutcomes}
              busy={importBusy}
              onFiles={onImportFiles}
            />
          </Panel>
          <ReportBrowserView
            section="reports"
            filters={filters}
            reports={reports}
            triageItems={triageItems}
            onReprocess={onReprocess}
            reprocessingReportId={reprocessingReportId}
            reprocessResults={reprocessResults}
          />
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
              <Panel>
                <AlignmentBreakdownView projection={alignment} />
              </Panel>
              <Panel variant="flush">
                <SourceVolumeView projection={sourceVolume} />
              </Panel>
            </>
          )}
        </div>
      </TabPanel>

      <TabPanel id="triage" activeId={activeTab}>
        <div style={sectionStack}>
          <ReportBrowserView
            section="triage"
            filters={filters}
            reports={reports}
            triageItems={triageItems}
            onReprocess={onReprocess}
            reprocessingReportId={reprocessingReportId}
            reprocessResults={reprocessResults}
          />
          <Panel>
            <p style={{ margin: 0, color: 'var(--color-ink-faint)' }}>
              <strong style={{ color: 'var(--color-ink)' }}>
                No failure reports received.
              </strong>{' '}
              Most providers do not send DMARC failure reports. An empty list is
              normal on its own and does not indicate a reporting problem.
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
