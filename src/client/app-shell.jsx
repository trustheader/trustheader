import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  ChevronRight,
  FileText,
  LayoutDashboard,
  Menu,
  Moon,
  Network,
  Plane,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Stethoscope,
  Sun,
  X,
} from 'lucide-react';

import { Avatar, EmptyState, Kbd } from './design-system.jsx';
import { resolveAppRoute } from './routes';
import {
  readThemePreference,
  writeThemePreference,
} from './theme-preference.js';
import DomainManagement from './domain-management.jsx';
import AlertsPage from './alerts.jsx';
import {
  AssessmentSurfacePage,
  ReportSurfacePage,
  SourceDrilldownPage,
  SourceInventoryPage,
  TlsSurfacePage,
} from './product-surfaces.jsx';

const navigation = [
  {
    label: 'Monitoring',
    items: [
      {
        href: '/',
        label: 'Overview',
        icon: LayoutDashboard,
        match: (route) => route === '/',
      },
      {
        href: '/domains',
        label: 'Domains',
        icon: Network,
        match: (route) => route.startsWith('/domains'),
      },
      { href: '/reports', label: 'Reports', icon: FileText },
      { href: '/assessments', label: 'Assessments', icon: Stethoscope },
      {
        href: '/sources',
        label: 'Sources',
        icon: Server,
        match: (route) => route.startsWith('/sources'),
      },
      { href: '/tls', label: 'TLS delivery', icon: ShieldAlert },
    ],
  },
  {
    label: 'Policy',
    items: [{ href: '/rollout', label: 'Rollout & enforcement', icon: Plane }],
  },
  {
    label: 'Automation',
    items: [{ href: '/alerts', label: 'Alerts & notifications', icon: Bell }],
  },
  {
    label: 'Platform',
    items: [{ href: '/diagnostics', label: 'Diagnostics', icon: Activity }],
  },
];

const drawerFocusableSelector =
  'a[href], button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function AppShell({ pathname = '/', search = '' }) {
  const [theme, setTheme] = useState(readThemePreference);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarRef = useRef(null);
  const navigationTriggerRef = useRef(null);
  const sidebarWasOpen = useRef(false);
  const route = resolveAppRoute(pathname);
  const policyDomain = selectedPolicyDomain(search);
  const currentLabel = findCurrentLabel(route);

  useEffect(() => writeThemePreference(undefined, theme), [theme]);
  useEffect(() => {
    if (sidebarOpen) {
      sidebarRef.current?.focus();
    } else if (sidebarWasOpen.current) {
      navigationTriggerRef.current?.focus();
    }
    sidebarWasOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebarOpen || sidebar === null) return undefined;

    function handleDrawerKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = Array.from(
        sidebar.querySelectorAll(drawerFocusableSelector),
      );
      const target = drawerFocusTarget(
        globalThis.document.activeElement,
        sidebar,
        focusable,
        event.shiftKey,
      );
      if (target === null) return;
      event.preventDefault();
      target.focus();
    }

    globalThis.document.addEventListener('keydown', handleDrawerKeyDown);
    return () =>
      globalThis.document.removeEventListener('keydown', handleDrawerKeyDown);
  }, [sidebarOpen]);

  return (
    <div className={`app ${theme === 'dark' ? 'dark' : ''}`} data-theme={theme}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <aside
        ref={sidebarRef}
        tabIndex="-1"
        className={`app-sidebar ${sidebarOpen ? 'app-sidebar-open' : ''}`}
        aria-label="Application navigation"
      >
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">
            <ShieldCheck size={18} />
          </span>
          <a href="/" aria-label="Lightkeep home">
            Lightkeep
          </a>
          <button
            className="sidebar-close"
            type="button"
            aria-label="Close navigation"
            onClick={() => setSidebarOpen(false)}
          >
            <X size={18} />
          </button>
        </div>
        <nav className="primary-nav" aria-label="Primary navigation">
          {navigation.map((group) => (
            <div className="nav-group" key={group.label}>
              <p>{group.label}</p>
              {group.items.map((item) => {
                const active = item.match?.(route) ?? route === item.href;
                const href = domainSurfaceHref(item.href, policyDomain);
                const Icon = item.icon;
                return (
                  <a
                    aria-current={active ? 'page' : undefined}
                    href={href}
                    key={item.href}
                  >
                    <Icon aria-hidden="true" size={18} />
                    <span>{item.label}</span>
                  </a>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <Avatar name="Operator" />
          <div>
            <strong>Operator</strong>
            <span>Signed in via Access</span>
          </div>
        </div>
      </aside>

      {sidebarOpen ? (
        <button
          className="sidebar-backdrop"
          type="button"
          aria-label="Close navigation"
          onClick={() => setSidebarOpen(false)}
        />
      ) : null}

      <div className="app-column" inert={sidebarOpen ? true : undefined}>
        <header className="app-topbar">
          <div className="topbar-inner">
            <button
              ref={navigationTriggerRef}
              className="navigation-trigger"
              type="button"
              aria-label="Open navigation"
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen(true)}
            >
              <Menu size={18} />
            </button>
            <nav className="breadcrumb" aria-label="Breadcrumb">
              <a href="/">Lightkeep</a>
              <ChevronRight aria-hidden="true" size={14} />
              <span>{currentLabel}</span>
            </nav>
            <div className="header-actions">
              <label className="theme-picker" htmlFor="theme-preference">
                <span className="visually-hidden">Theme</span>
                {theme === 'dark' ? (
                  <Moon aria-hidden="true" size={15} />
                ) : (
                  <Sun aria-hidden="true" size={15} />
                )}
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
              <button
                className="search-trigger"
                type="button"
                disabled
                aria-label="Search is not available yet"
              >
                <Search aria-hidden="true" size={14} />
                <span>Search…</span>
                <Kbd>⌘K</Kbd>
              </button>
            </div>
          </div>
        </header>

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
          {route === '/rollout' ? (
            <UnavailableSurface title="Rollout & enforcement" />
          ) : null}
          {route === '/diagnostics' ? (
            <UnavailableSurface title="Diagnostics" />
          ) : null}
        </main>
      </div>
    </div>
  );
}

export function drawerFocusTarget(
  activeElement,
  container,
  focusable,
  shiftKey,
) {
  if (focusable.length === 0) return container;
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!container.contains(activeElement)) return shiftKey ? last : first;
  if (shiftKey && (activeElement === first || activeElement === container)) {
    return last;
  }
  if (!shiftKey && activeElement === last) return first;
  return null;
}

function selectedPolicyDomain(search) {
  const values = new globalThis.URLSearchParams(search).getAll('policyDomain');
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function domainSurfaceHref(path, policyDomain) {
  if (
    !['/reports', '/assessments', '/tls'].includes(path) ||
    policyDomain === null
  )
    return path;
  return `${path}?policyDomain=${encodeURIComponent(policyDomain)}`;
}

function findCurrentLabel(route) {
  for (const group of navigation) {
    const item = group.items.find(
      (candidate) => candidate.match?.(route) ?? route === candidate.href,
    );
    if (item !== undefined) return item.label;
  }
  return 'Overview';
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

function UnavailableSurface({ title }) {
  return (
    <EmptyState title={`${title} is not available yet`}>
      Its data contract is tracked separately; Lightkeep will not fabricate
      unavailable evidence.
    </EmptyState>
  );
}
