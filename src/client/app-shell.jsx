import { useState } from 'react';

import { resolveAppRoute } from './routes';
import DomainManagement from './domain-management.jsx';
import AlertsPage from './alerts.jsx';
import {
  AssessmentSurfacePage,
  ReportSurfacePage,
  SourceDrilldownPage,
  SourceInventoryPage,
  TlsSurfacePage,
} from './product-surfaces.jsx';

export default function AppShell({ pathname = '/', search = '' }) {
  const [theme, setTheme] = useState('system');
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
          <a
            aria-current={route === '/alerts' ? 'page' : undefined}
            href="/alerts"
          >
            Alerts
          </a>
        </nav>

        <main id="main-content" className="main-content" tabIndex="-1">
          {route === '/' ? <FirstRun /> : null}
          {route === '/domains' ||
          route === '/domains/new' ||
          route === '/domains/:domain' ? (
            <DomainManagement pathname={pathname} />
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
          {route === '/alerts' ? <AlertsPage /> : null}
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
