import { useState } from 'react';

import { resolveAppRoute } from './routes';
import {
  AssessmentSurfacePage,
  ReportSurfacePage,
  SourceDrilldownPage,
  SourceInventoryPage,
  TlsSurfacePage,
} from './product-surfaces.jsx';

const modeDetails = {
  central: {
    name: 'Central routing',
    detail:
      'Uses a per-domain report token at the reporting domain. It centralises routing while keeping each monitored domain distinct.',
  },
  'per-zone': {
    name: 'Per-domain routing',
    detail:
      'Uses an address matching the monitored domain below the reporting domain. It is easier to inspect per domain but needs matching routing configuration.',
  },
};

export default function AppShell({ pathname = '/', search = '' }) {
  const [theme, setTheme] = useState('system');
  const [draftDomain, setDraftDomain] = useState('');
  const [ingestMode, setIngestMode] = useState('central');
  const [previewNotice, setPreviewNotice] = useState('');
  const route = resolveAppRoute(pathname);
  const policyDomain = selectedPolicyDomain(search);

  return (
    <div className="app" data-theme={theme === 'system' ? undefined : theme}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="app-header">
        <a
          className="brand"
          href="/"
          aria-label="Email security dashboard home"
        >
          <span aria-hidden="true">✦</span> Email security
        </a>
        <div className="header-actions">
          <label className="theme-picker" htmlFor="theme-preference">
            Theme
            <select
              id="theme-preference"
              value={theme}
              onChange={(event) => setTheme(event.target.value)}
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
        </div>
      </header>

      <div className="app-layout">
        <nav className="primary-nav" aria-label="Primary navigation">
          <a aria-current={route === '/' ? 'page' : undefined} href="/">
            Overview
          </a>
          <a
            aria-current={route.startsWith('/domains') ? 'page' : undefined}
            href="/domains"
          >
            Domains
          </a>
          <a
            aria-current={route === '/reports' ? 'page' : undefined}
            href={domainSurfaceHref('/reports', policyDomain)}
          >
            Reports
          </a>
          <a
            aria-current={route === '/assessments' ? 'page' : undefined}
            href={domainSurfaceHref('/assessments', policyDomain)}
          >
            Assessments
          </a>
          <a
            aria-current={route.startsWith('/sources') ? 'page' : undefined}
            href="/sources"
          >
            Sources
          </a>
          <a
            aria-current={route === '/tls' ? 'page' : undefined}
            href={domainSurfaceHref('/tls', policyDomain)}
          >
            TLS delivery
          </a>
        </nav>

        <main id="main-content" className="main-content" tabIndex="-1">
          {route === '/' ? <FirstRun /> : null}
          {route === '/domains' ||
          route === '/domains/new' ||
          route === '/domains/:domain' ? (
            <DomainManagement
              draftDomain={draftDomain}
              ingestMode={ingestMode}
              onDomainChange={setDraftDomain}
              onModeChange={setIngestMode}
              onPreview={() =>
                setPreviewNotice(
                  'No request was sent. Domain creation, editing, removal, and DNS verification need a domain-management API route.',
                )
              }
              previewNotice={previewNotice}
            />
          ) : null}
          {route === '/reports' ? <ReportSurfacePage search={search} /> : null}
          {route === '/assessments' ? (
            <AssessmentSurfacePage search={search} />
          ) : null}
          {route === '/sources' ? <SourceInventoryPage /> : null}
          {route === '/sources/:source' ? (
            <SourceDrilldownPage pathname={pathname} />
          ) : null}
          {route === '/tls' ? <TlsSurfacePage search={search} /> : null}
        </main>
      </div>
    </div>
  );
}

function selectedPolicyDomain(search) {
  const values = new globalThis.URLSearchParams(search).getAll('policyDomain');
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function domainSurfaceHref(path, policyDomain) {
  return policyDomain === null
    ? path
    : `${path}?policyDomain=${encodeURIComponent(policyDomain)}`;
}

function FirstRun() {
  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">First run</p>
        <h1>Start by adding a monitored domain</h1>
        <p>
          Publishing the required DNS records is the point at which reporting
          can begin. Until then, an empty dashboard is expected.
        </p>
      </div>

      <section
        className="onboarding-card"
        aria-labelledby="walkthrough-heading"
      >
        <h2 id="walkthrough-heading">Set up reporting</h2>
        <ol className="step-list">
          <li>
            <strong>Add a monitored domain.</strong> Choose the domain and the
            ingest mode that fits its routing.
          </li>
          <li>
            <strong>Publish the generated DNS records.</strong> Verification
            checks the exact records, rather than asking for confirmation.
          </li>
          <li>
            <strong>Wait for reports.</strong> Receiver schedules vary, so first
            data may take several days after verification succeeds.
          </li>
        </ol>
        <a className="button" href="/domains/new">
          Add a monitored domain
        </a>
      </section>

      <section className="empty-state" aria-labelledby="no-reports-heading">
        <h2 id="no-reports-heading">No reports yet</h2>
        <p>
          There are no monitored domains yet. Once a domain is verified, this
          view will clearly distinguish waiting for reports from a missing DNS
          record that prevents delivery.
        </p>
      </section>
    </>
  );
}

function DomainManagement({
  draftDomain,
  ingestMode,
  onDomainChange,
  onModeChange,
  onPreview,
  previewNotice,
}) {
  const detail = modeDetails[ingestMode];

  return (
    <>
      <div className="page-heading page-heading-with-action">
        <div>
          <p className="eyebrow">Domain management</p>
          <h1>Configure monitored domains</h1>
          <p>
            Add a domain, publish the records it needs, then verify what is
            actually in DNS.
          </p>
        </div>
        <a className="button button-secondary" href="/domains/new#backfill">
          Import a backfill
        </a>
      </div>

      <section
        className="setup-grid"
        aria-label="Domain setup and verification states"
      >
        <form
          className="panel"
          onSubmit={(event) => {
            event.preventDefault();
            onPreview();
          }}
        >
          <h2>Add or edit a domain</h2>
          <p className="muted">
            This is a client preview. It does not create or edit a monitored
            domain.
          </p>
          <label htmlFor="monitored-domain">Monitored domain</label>
          <input
            id="monitored-domain"
            name="monitored-domain"
            autoComplete="off"
            placeholder="your-domain.invalid"
            value={draftDomain}
            onChange={(event) => onDomainChange(event.target.value)}
          />

          <fieldset>
            <legend>Ingest mode</legend>
            {Object.entries(modeDetails).map(([value, option]) => (
              <label className="choice" key={value}>
                <input
                  type="radio"
                  name="ingest-mode"
                  value={value}
                  checked={ingestMode === value}
                  onChange={() => onModeChange(value)}
                />
                <span>
                  <strong>{option.name}</strong>
                  <small>{option.detail}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <button type="submit">Preview setup boundary</button>
          {previewNotice ? (
            <p className="notice" role="status">
              {previewNotice}
            </p>
          ) : null}
        </form>

        <section className="panel" aria-labelledby="records-heading">
          <h2 id="records-heading">DNS records to publish</h2>
          <p>
            {detail.name} is selected. Exact, copyable values cannot be shown
            safely until the authenticated API returns the monitored domain,
            reporting domain, report token, and record set for this
            configuration.
          </p>
          <dl className="boundary-list">
            <div>
              <dt>Required API field</dt>
              <dd>Monitored domain</dd>
            </div>
            <div>
              <dt>Required API field</dt>
              <dd>Reporting domain</dd>
            </div>
            <div>
              <dt>Required API field</dt>
              <dd>Per-domain report token for central routing</dd>
            </div>
            <div>
              <dt>Required API field</dt>
              <dd>Exact DNS record name, type, and value</dd>
            </div>
          </dl>
          <button type="button" disabled aria-describedby="records-heading">
            Copy record unavailable
          </button>
        </section>
      </section>

      <section className="state-section" aria-labelledby="states-heading">
        <div>
          <p className="eyebrow">No-data states</p>
          <h2 id="states-heading">What an empty dashboard means</h2>
        </div>
        <div className="state-grid">
          <article className="state-card state-waiting">
            <p className="state-label">Verified · waiting for data</p>
            <h3>Reports are still expected</h3>
            <p>
              DNS is verified. Receiver schedules vary, and the first report can
              take several days.
            </p>
          </article>
          <article className="state-card state-problem">
            <p className="state-label">Misconfigured · action needed</p>
            <h3>A required record is missing</h3>
            <p>
              The verification response must name the missing record and
              expected value here. It is not yet available from the frozen API.
            </p>
          </article>
          <article className="state-card state-backfill" id="backfill">
            <p className="state-label">Need data now?</p>
            <h3>Import a backfill</h3>
            <p>
              Backfill import is the path to immediate historical data. It needs
              an import API before this control can begin an upload.
            </p>
          </article>
        </div>
      </section>

      <section className="removal-note" aria-labelledby="removal-heading">
        <h2 id="removal-heading">Removing a domain</h2>
        <p>
          Removal must explain the retention outcome for already-ingested data
          before any mutation is offered. That retention decision and removal
          operation are not exposed by the frozen API, so this shell does not
          present a destructive action.
        </p>
      </section>
    </>
  );
}
