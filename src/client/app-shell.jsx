import { Component, lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  CalendarClock,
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

import {
  Avatar,
  ErrorState,
  Kbd,
  RouteLoadingState,
} from './design-system.jsx';
import { defaultFetch } from '../shared/fetcher.ts';
import { resolveAppRoute } from './routes';
import {
  readThemePreference,
  writeThemePreference,
} from './theme-preference.js';

const OverviewPage = lazy(() => import('./overview.jsx'));
const DomainManagement = lazy(() => import('./domain-management.jsx'));
const DelegationExitPage = lazy(() => import('./delegation-exit.jsx'));
const AlertsPage = lazy(() => import('./alerts.jsx'));
const ScheduledExportsPage = lazy(() => import('./scheduled-exports.jsx'));
const RolloutPage = lazy(() => import('./rollout.jsx'));
const DiagnosticsPage = lazy(() => import('./diagnostics.jsx'));
const ReportSurfacePage = lazy(() =>
  import('./product-surfaces.jsx').then((module) => ({
    default: module.ReportSurfacePage,
  })),
);
const AssessmentSurfacePage = lazy(() =>
  import('./product-surfaces.jsx').then((module) => ({
    default: module.AssessmentSurfacePage,
  })),
);
const SourceInventoryPage = lazy(() =>
  import('./product-surfaces.jsx').then((module) => ({
    default: module.SourceInventoryPage,
  })),
);
const SourceDrilldownPage = lazy(() =>
  import('./product-surfaces.jsx').then((module) => ({
    default: module.SourceDrilldownPage,
  })),
);
const TlsSurfacePage = lazy(() =>
  import('./product-surfaces.jsx').then((module) => ({
    default: module.TlsSurfacePage,
  })),
);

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
    items: [
      { href: '/alerts', label: 'Alerts & notifications', icon: Bell },
      {
        href: '/scheduled-exports',
        label: 'Scheduled exports',
        icon: CalendarClock,
      },
    ],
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
          <a href="/" aria-label="TrustHeader home">
            TrustHeader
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
              <a href="/">TrustHeader</a>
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
          <RouteErrorBoundary key={`${route}:${search}`}>
            <Suspense fallback={<RouteLoadingState />}>
              {route === '/' ? <OverviewPage /> : null}
              {route === '/domains/:domain/exit' ? (
                <DelegationExitRoute pathname={pathname} />
              ) : null}
              {route === '/domains' ||
              route === '/domains/new' ||
              route === '/domains/:domain' ? (
                <DomainManagement pathname={pathname} />
              ) : null}
              {route === '/reports' ? (
                <ReportSurfacePage search={search} />
              ) : null}
              {route === '/assessments' ? (
                <AssessmentSurfacePage search={search} />
              ) : null}
              {route === '/sources' ? <SourceInventoryPage /> : null}
              {route === '/sources/:source' ? (
                <SourceDrilldownPage pathname={pathname} />
              ) : null}
              {route === '/tls' ? <TlsSurfacePage search={search} /> : null}
              {route === '/alerts' ? <AlertsPage /> : null}
              {route === '/scheduled-exports' ? <ScheduledExportsPage /> : null}
              {route === '/rollout' ? <RolloutPage /> : null}
              {route === '/diagnostics' ? <DiagnosticsPage /> : null}
            </Suspense>
          </RouteErrorBoundary>
        </main>
      </div>
    </div>
  );
}

export async function loadDelegationExitBundle(
  domain,
  request = defaultFetch,
  signal = undefined,
) {
  const normalizedDomain = domain.trim();
  if (normalizedDomain === '') {
    throw new Error('A monitored domain is required to load the exit bundle.');
  }
  const response = await request(
    `/api/v1/domains/${encodeURIComponent(normalizedDomain)}/exit`,
    {
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    },
  );
  const body = await response.json().catch(() => null);
  if (
    !response.ok ||
    body?.status !== 'ok' ||
    body?.data?.bundle === null ||
    typeof body?.data?.bundle !== 'object'
  ) {
    throw new Error(
      body?.error?.message ??
        (response.ok
          ? 'The exit bundle response was invalid.'
          : `The request failed with ${response.status}.`),
    );
  }
  return body.data.bundle;
}

function DelegationExitRoute({ pathname }) {
  const domain = domainFromExitPath(pathname);
  const [state, setState] = useState({ status: 'loading' });

  useEffect(() => {
    if (domain === null) {
      setState({
        status: 'error',
        message: 'The monitored domain in this exit link is invalid.',
      });
      return undefined;
    }

    const controller = new globalThis.AbortController();
    let cancelled = false;
    setState({ status: 'loading' });
    void loadDelegationExitBundle(domain, defaultFetch, controller.signal)
      .then((bundle) => {
        if (!cancelled) setState({ status: 'ready', bundle });
      })
      .catch((error) => {
        if (cancelled || error?.name === 'AbortError') return;
        setState({
          status: 'error',
          message:
            error instanceof Error
              ? error.message
              : 'The exit bundle could not be loaded.',
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain]);

  if (state.status === 'loading') {
    return <RouteLoadingState label="Loading the delegation exit bundle" />;
  }
  if (state.status === 'error') {
    return (
      <ErrorState title="Exit bundle could not load">
        <p>{state.message}</p>
      </ErrorState>
    );
  }
  return <DelegationExitPage bundle={state.bundle} />;
}

function domainFromExitPath(pathname) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const match = path.match(/^\/domains\/([^/]+)\/exit$/u);
  if (match?.[1] === undefined) return null;
  try {
    const domain = decodeURIComponent(match[1]);
    return domain.trim() === '' ? null : domain;
  } catch {
    return null;
  }
}

export class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <ErrorState title="Unable to load this view">
        <p>The view bundle could not be loaded. Reload to try again.</p>
        <button
          className="button button-primary"
          type="button"
          onClick={() => globalThis.location?.reload()}
        >
          Reload view
        </button>
      </ErrorState>
    );
  }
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
  if (route === '/domains/:domain/exit') return 'Exit and portability';
  for (const group of navigation) {
    const item = group.items.find(
      (candidate) => candidate.match?.(route) ?? route === candidate.href,
    );
    if (item !== undefined) return item.label;
  }
  return 'Overview';
}
