import { Toaster } from "@m7kni/ui";
import {
  ArrowsLeftRightIcon,
  BellIcon,
  CalendarDotIcon,
  CaretDownIcon,
  CaretRightIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  HardDrivesIcon,
  IdentificationCardIcon,
  ListIcon,
  ListMagnifyingGlassIcon,
  LockKeyIcon,
  MagnifyingGlassIcon,
  MoonIcon,
  PaperPlaneTiltIcon,
  PulseIcon,
  SealCheckIcon,
  ShieldCheckIcon,
  SirenIcon,
  ChartLineUpIcon,
  StethoscopeIcon,
  SunIcon,
  TrayArrowDownIcon,
  TreeStructureIcon,
  UsersThreeIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Component, lazy, Suspense, useEffect, useRef, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { useSurface } from "./surface-shared.jsx";
import { scheduleDomainRead } from "./domain-management/requests.js";
import { DomainHeader } from "./domain-management/header.jsx";
import { DOMAIN_SECTIONS } from "./domain-sections.js";
import NotFoundPage from "./not-found.jsx";
import { isViewer, navigate, resolveAppRoute } from "./routes";
import { Avatar, Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import {
  applyThemePreference,
  readThemePreference,
  resolveThemePreference,
  writeThemePreference,
} from "./theme-preference.js";

const OverviewPage = lazy(() => import("./overview.jsx"));
const DomainManagement = lazy(() => import("./domain-management.jsx"));
const DelegationExitPage = lazy(() => import("./delegation-exit.jsx"));
const AlertsPage = lazy(() => import("./alerts.jsx"));
const ScheduledExportsPage = lazy(() => import("./scheduled-exports.jsx"));
const BulkExportPage = lazy(() => import("./bulk-export.jsx"));
const RolloutPage = lazy(() => import("./rollout.jsx"));
const DiagnosticsPage = lazy(() => import("./diagnostics.jsx"));
const RolesPage = lazy(() => import("./roles.jsx"));
const AuditPage = lazy(() => import("./audit.jsx"));
const UsagePage = lazy(() => import("./usage.jsx"));
const RetentionPage = lazy(() => import("./retention.jsx"));
const IncidentsPage = lazy(() => import("./incidents.jsx"));
const RegistrationPage = lazy(() => import("./registration.jsx"));
const CompliancePage = lazy(() => import("./compliance.jsx"));
const PendingChangesPage = lazy(() => import("./pending-changes.jsx"));
const SpamCheckPage = lazy(() => import("./spam-check.jsx"));
const SearchPage = lazy(() => import("./search.jsx"));
const InboundPage = lazy(() => import("./inbound.jsx"));
const InboundSetupPage = lazy(() => import("./inbound-setup.jsx"));
const InboundCorrespondentPage = lazy(() => import("./inbound-correspondent.jsx"));
const InboundSignalsPage = lazy(() => import("./inbound-signals.jsx"));
const RelayPage = lazy(() => import("./relay.jsx"));
const domainSectionPages = new Map(
  DOMAIN_SECTIONS.map((section) => [section.path, lazy(section.load)]),
);
const ReportSurfacePage = lazy(() =>
  import("./report-surface.jsx").then((module) => ({
    default: module.ReportSurfacePage,
  })),
);
const AssessmentSurfacePage = lazy(() =>
  import("./assessment-surface.jsx").then((module) => ({
    default: module.AssessmentSurfacePage,
  })),
);
const SourceInventoryPage = lazy(() =>
  import("./source-surface.jsx").then((module) => ({
    default: module.SourceInventoryPage,
  })),
);
const SourceDrilldownPage = lazy(() =>
  import("./source-surface.jsx").then((module) => ({
    default: module.SourceDrilldownPage,
  })),
);
const TlsSurfacePage = lazy(() =>
  import("./tls-surface.jsx").then((module) => ({
    default: module.TlsSurfacePage,
  })),
);

export const navigation = [
  {
    label: "Monitoring",
    items: [
      {
        href: "/",
        label: "Overview",
        icon: ChartLineUpIcon,
        match: (route) => route === "/",
      },
      {
        href: "/domains",
        label: "Domains",
        icon: TreeStructureIcon,
        match: (route) => route.startsWith("/domains"),
      },
      { href: "/reports", label: "Reports", icon: FileTextIcon },
      { href: "/assessments", label: "Assessments", icon: StethoscopeIcon },
      {
        href: "/sources",
        label: "Sources",
        icon: HardDrivesIcon,
        match: (route) => route.startsWith("/sources"),
      },
      { href: "/tls", label: "TLS delivery", icon: LockKeyIcon },
      { href: "/incidents", label: "Spoof incidents", icon: SirenIcon },
      {
        href: "/registration",
        label: "Registrations",
        icon: IdentificationCardIcon,
      },
      {
        href: "/inbound",
        label: "Inbound analysis",
        icon: TrayArrowDownIcon,
        inboundOnly: true,
        match: (route) => route.startsWith("/inbound"),
      },
    ],
  },
  {
    label: "Policy",
    items: [
      {
        href: "/rollout",
        label: "Rollout & enforcement",
        icon: PaperPlaneTiltIcon,
      },
      {
        href: "/compliance",
        label: "Compliance evidence",
        icon: SealCheckIcon,
      },
    ],
  },
  {
    label: "Automation",
    items: [
      { href: "/alerts", label: "Alerts & notifications", icon: BellIcon },
      {
        href: "/scheduled-exports",
        label: "Scheduled exports",
        icon: CalendarDotIcon,
      },
      { href: "/data-export", label: "Data export", icon: DownloadSimpleIcon },
      { href: "/relay", label: "Relay", icon: ArrowsLeftRightIcon },
    ],
  },
  {
    label: "Tools",
    items: [
      { href: "/spam-check", label: "Spam check", icon: ShieldCheckIcon },
      { href: "/diagnostics", label: "Diagnostics", icon: PulseIcon },
    ],
  },
  {
    label: "Administration",
    items: [
      { href: "/roles", label: "Access and roles", icon: UsersThreeIcon },
      { href: "/audit", label: "Audit log", icon: ListMagnifyingGlassIcon },
      { href: "/usage", label: "Storage and usage", icon: DatabaseIcon },
      { href: "/retention", label: "Retention", icon: CalendarDotIcon },
      {
        href: "/pending-changes",
        label: "Pending changes",
        icon: FileTextIcon,
      },
    ],
  },
];

const drawerFocusableSelector =
  'a[href], button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const domainScopeRoutes = new Set(["/reports", "/assessments", "/tls"]);

export const POLICY_DOMAIN_SCOPE_STORAGE_KEY = "trustheader-policy-domain-scope";

export default function AppShell({
  pathname: initialPath = "/",
  search: initialSearch = "",
  instanceRequest = defaultFetch,
  inboundNavigationVisible = false,
}) {
  const [{ pathname, search }, setLocation] = useState({
    pathname: initialPath,
    search: initialSearch,
  });
  useEffect(() => {
    setLocation({ pathname: initialPath, search: initialSearch });
  }, [initialPath, initialSearch]);
  const main = useRef(null);
  const [theme, setTheme] = useState(readThemePreference);
  const [resolvedTheme, setResolvedTheme] = useState(() => resolveThemePreference(theme));
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState(() =>
    Object.fromEntries(navigation.map((group) => [group.label, true])),
  );
  const [demoMode, setDemoMode] = useState(false);
  const [overviewViewer, setOverviewViewer] = useState(null);
  const sidebarRef = useRef(null);
  const navigationTriggerRef = useRef(null);
  const sidebarWasOpen = useRef(false);
  const route = resolveAppRoute(pathname);
  const domains = useSurface(domainScopeRoutes.has(route) ? "/api/v1/domains" : null);
  const domainScope = resolvePolicyDomainScope(pathname, search);
  const policyDomain = domainScope.policyDomain;
  const currentLabel = breadcrumbLabel(pathname, route);
  // These pages follow their own search. Rollout selects a domain from the loaded assessments and
  // Sources changes tab, both without loading the evidence again.
  const routeKey =
    route === "/rollout" || route === "/sources"
      ? route
      : `${route === "/domains/:domain/:section" ? route : pathname}:${domainScope.search}`;

  useEffect(() => {
    function followLocation() {
      const { pathname, search } = globalThis.location;
      setSidebarOpen(false);
      setLocation({ pathname, search });
    }
    document.addEventListener("click", followLink);
    globalThis.addEventListener("popstate", followLocation);
    globalThis.addEventListener("console-navigation", followLocation);
    return () => {
      document.removeEventListener("click", followLink);
      globalThis.removeEventListener("popstate", followLocation);
      globalThis.removeEventListener("console-navigation", followLocation);
    };
  }, []);

  useEffect(() => {
    function openSearch(event) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "k" ||
        sidebarOpen ||
        document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]') ||
        event.target?.closest?.('input, textarea, select, [contenteditable="true"]')
      )
        return;
      event.preventDefault();
      if (route === "/search") document.getElementById("global-search-query")?.focus();
      else navigate("/search");
    }
    document.addEventListener("keydown", openSearch);
    return () => document.removeEventListener("keydown", openSearch);
  }, [route, sidebarOpen]);

  const awayFromOverview = route !== "/";
  useEffect(() => {
    if (!awayFromOverview || overviewViewer !== null) return;
    return scheduleDomainRead(async (signal) => {
      try {
        const response = await defaultFetch("/api/v1/overview", {
          signal,
          headers: { accept: "application/json" },
        });
        const body = response.ok ? await response.json() : null;
        if (!signal.aborted && body?.status === "ok" && isViewer(body.data?.viewer))
          setOverviewViewer(body.data.viewer);
      } catch {
        // A failed viewer lookup leaves the explicit unavailable state in place.
      }
    });
  }, [awayFromOverview, overviewViewer]);

  useEffect(() => writeThemePreference(undefined, theme), [theme]);
  useEffect(() => {
    const media = globalThis.window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      applyThemePreference(undefined, theme, media);
      setResolvedTheme(resolveThemePreference(theme, media));
    };
    apply();
    if (theme !== "system") return undefined;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    if (!hasDemoModeHint()) return undefined;
    let cancelled = false;
    void loadInstanceStatus(instanceRequest)
      .then((status) => {
        if (!cancelled) setDemoMode(status.demoMode);
      })
      .catch(() => {
        if (!cancelled) setDemoMode(false);
      });
    return () => {
      cancelled = true;
    };
  }, [instanceRequest]);
  useEffect(() => {
    if (!domainScope.restored || globalThis.history?.replaceState === undefined) return;
    const hash = globalThis.location?.hash ?? "";
    globalThis.history.replaceState(
      globalThis.history.state,
      "",
      `${pathname}${domainScope.search}${hash}`,
    );
  }, [domainScope.restored, domainScope.search, pathname]);
  useEffect(() => {
    if (sidebarOpen) {
      sidebarRef.current?.focus();
    } else if (sidebarWasOpen.current) {
      navigationTriggerRef.current?.focus();
    }
    sidebarWasOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  const previousPage = useRef({ pathname, search });
  useEffect(() => {
    if (previousPage.current.pathname === pathname && previousPage.current.search === search)
      return;
    previousPage.current = { pathname, search };
    if (!main.current?.contains(document.activeElement))
      main.current?.focus({ preventScroll: true });
    main.current?.scrollTo(0, 0);
  }, [pathname, search]);
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebarOpen || sidebar === null) return undefined;

    function handleDrawerKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = Array.from(sidebar.querySelectorAll(drawerFocusableSelector));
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

    globalThis.document.addEventListener("keydown", handleDrawerKeyDown);
    return () => globalThis.document.removeEventListener("keydown", handleDrawerKeyDown);
  }, [sidebarOpen]);

  return (
    <div className="app" data-theme={resolvedTheme}>
      <Toaster
        closeButton
        duration={4000}
        visibleToasts={2}
        toastOptions={{
          classNames: {
            toast: "cn-toast font-sans",
            closeButton: "focus-visible:outline-3 focus-visible:outline-ring",
          },
          closeButtonAriaLabel: "Dismiss notification",
        }}
      />
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <aside
        ref={sidebarRef}
        tabIndex={-1}
        className={`app-sidebar ${sidebarOpen ? "app-sidebar-open" : ""}`}
        aria-label="Application navigation"
      >
        <div className="sidebar-brand">
          <svg className="brand-mark" aria-hidden="true" width={32} height={32} viewBox="0 0 72 72">
            <g fill="currentColor">
              <path d="M5 29 27 46q4 3 8 0l22-17q6 1 9 0v23q0 11-11 11H16Q5 63 5 52ZM8 24q3-5 10-5h24q1 3 4 6l-15 12Z" />
            </g>
            <g fill="var(--color-bg-action)">
              <path
                fillRule="evenodd"
                d="M69 14a12 12 0 1 1-24 0 12 12 0 1 1 24 0Zm-7 0a5 5 0 1 0-10 0 5 5 0 1 0 10 0Z"
              />
            </g>
          </svg>
          <a href="/" aria-label="TrustHeader home">
            TrustHeader
          </a>
          <button
            className="sidebar-close"
            type="button"
            aria-label="Close navigation"
            onClick={() => setSidebarOpen(false)}
          >
            <XIcon weight="bold" size={18} />
          </button>
        </div>
        <nav className="primary-nav" aria-label="Primary navigation">
          {navigation.map((group) => (
            <div className="nav-group" key={group.label}>
              <button
                type="button"
                title={group.label}
                aria-expanded={expandedGroups[group.label]}
                aria-controls={`navigation-group-${group.label}`}
                onClick={() =>
                  setExpandedGroups((current) => ({
                    ...current,
                    [group.label]: !current[group.label],
                  }))
                }
              >
                {group.label}
                <CaretDownIcon weight="bold" aria-hidden="true" size={14} />
              </button>
              {expandedGroups[group.label] ? (
                <ul id={`navigation-group-${group.label}`}>
                  {group.items
                    .filter((item) => !item.inboundOnly || inboundNavigationVisible)
                    .map((item) => {
                      const active = item.match?.(route) ?? route === item.href;
                      const href = domainSurfaceHref(item.href, policyDomain);
                      const Icon = item.icon;
                      return (
                        <li key={item.href}>
                          <a
                            aria-current={active ? "page" : undefined}
                            href={href}
                            title={item.label}
                          >
                            <Icon weight="duotone" aria-hidden="true" size={18} />
                            <span>{item.label}</span>
                          </a>
                        </li>
                      );
                    })}
                </ul>
              ) : null}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <Avatar name={overviewViewer?.identity ?? "Access"} />
          <div className="min-w-0 wrap-anywhere">
            {overviewViewer === null ? (
              <span>Identity unavailable</span>
            ) : (
              <>
                <strong className="font-mono" data-sidebar-identity="true">
                  {overviewViewer.identity}
                </strong>
                <span className="capitalize" data-sidebar-role="true">
                  {overviewViewer.role}
                </span>
              </>
            )}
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
        <DemoModeBanner demoMode={demoMode} />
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
              <ListIcon weight="bold" size={18} />
            </button>
            <nav className="breadcrumb" aria-label="Breadcrumb">
              <a href="/">TrustHeader</a>
              <CaretRightIcon weight="bold" aria-hidden="true" size={14} />
              {currentLabel}
            </nav>
            <div className="header-actions">
              <a
                className="search-trigger"
                href="/search"
                aria-label="Search"
                aria-keyshortcuts="Control+k Meta+k"
                title="Search (Ctrl or Command + K)"
              >
                <MagnifyingGlassIcon aria-hidden="true" size={18} />
                <span>Search</span>
              </a>
              <label className="theme-picker" htmlFor="theme-preference">
                <span className="visually-hidden">Theme</span>
                {resolvedTheme === "dark" ? (
                  <MoonIcon aria-hidden="true" size={18} />
                ) : (
                  <SunIcon aria-hidden="true" size={18} />
                )}
                <select
                  id="theme-preference"
                  value={theme}
                  onChange={(event) => {
                    const nextTheme = event.target.value;
                    writeThemePreference(undefined, nextTheme);
                    applyThemePreference(undefined, nextTheme);
                    setTheme(nextTheme);
                  }}
                >
                  <option value="system">System</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
            </div>
          </div>
        </header>

        <main ref={main} id="main-content" className="main-content" tabIndex={-1}>
          <RouteErrorBoundary key={routeKey}>
            <Suspense fallback={<RouteLoadingState />}>
              {route === "/" ? <OverviewPage onViewer={setOverviewViewer} /> : null}
              {route === "/domains/:domain/exit" ? <DomainExitRoute pathname={pathname} /> : null}
              {route === "/domains" || route === "/domains/new" || route === "/domains/:domain" ? (
                <DomainManagement key={pathname} pathname={pathname} />
              ) : null}
              {route === "/domains/:domain/:section" ? (
                <DomainSectionRoute pathname={pathname} search={domainScope.search} />
              ) : null}
              {route === "/reports" ? (
                <ReportSurfacePage
                  domains={domains}
                  onDomainScope={writeRememberedPolicyDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/assessments" ? (
                <AssessmentSurfacePage
                  domains={domains}
                  onDomainScope={writeRememberedPolicyDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/sources" ? <SourceInventoryPage search={search} /> : null}
              {route === "/sources/:source" ? <SourceDrilldownPage pathname={pathname} /> : null}
              {route === "/tls" ? (
                <TlsSurfacePage
                  domains={domains}
                  onDomainScope={writeRememberedPolicyDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/alerts" ? <AlertsPage /> : null}
              {route === "/scheduled-exports" ? <ScheduledExportsPage /> : null}
              {route === "/data-export" ? <BulkExportPage /> : null}
              {route === "/rollout" ? <RolloutPage search={search} /> : null}
              {route === "/diagnostics" ? <DiagnosticsPage /> : null}
              {route === "/roles" ? <RolesPage /> : null}
              {route === "/audit" ? <AuditPage /> : null}
              {route === "/usage" ? <UsagePage /> : null}
              {route === "/retention" ? <RetentionPage /> : null}
              {route === "/incidents" ? <IncidentsPage /> : null}
              {route === "/registration" ? <RegistrationPage /> : null}
              {route === "/compliance" ? <CompliancePage /> : null}
              {route === "/pending-changes" ? <PendingChangesPage /> : null}
              {route === "/spam-check" ? <SpamCheckPage /> : null}
              {route === "/search" ? <SearchPage search={domainScope.search} /> : null}
              {route === "/inbound" ? <InboundPage /> : null}
              {route === "/inbound/setup" ? <InboundSetupPage /> : null}
              {route === "/inbound/correspondents/:domain" ? (
                <InboundCorrespondentRoute pathname={pathname} />
              ) : null}
              {route === "/inbound/signals" ? <InboundSignalsPage /> : null}
              {route === "/relay" ? <RelayPage /> : null}
              {route === "/not-found" ? <NotFoundPage /> : null}
            </Suspense>
          </RouteErrorBoundary>
        </main>
      </div>
    </div>
  );
}

function InboundCorrespondentRoute({ pathname }) {
  const match = /^\/inbound\/correspondents\/([^/]+)$/u.exec(pathname);
  if (match?.[1] === undefined) return <NotFoundPage />;
  try {
    const domain = decodeURIComponent(match[1]).trim().toLowerCase();
    return domain === "" ? <NotFoundPage /> : <InboundCorrespondentPage domain={domain} />;
  } catch {
    return <NotFoundPage />;
  }
}

function DomainSectionRoute({ pathname, search = "" }) {
  const match = /^\/domains\/([^/]+)\/([^/]+)$/u.exec(pathname.replace(/\/+$/, ""));
  if (match === null) return <NotFoundPage />;
  let domain;
  try {
    domain = decodeURIComponent(match[1]).trim().toLowerCase();
  } catch {
    return <NotFoundPage />;
  }
  const section = DOMAIN_SECTIONS.find(({ path }) => path === match[2]);
  const Page = section === undefined ? undefined : domainSectionPages.get(section.path);
  if (domain === "" || Page === undefined) return <NotFoundPage />;
  return (
    <DomainSubpage domain={domain} section={section.path}>
      <Page domain={domain} pathname={pathname} search={search} />
    </DomainSubpage>
  );
}

function DomainExitRoute({ pathname }) {
  const domain = domainFromExitPath(pathname);
  return (
    <DomainSubpage domain={domain} section="exit">
      <DelegationExitRoute domain={domain} />
    </DomainSubpage>
  );
}

function DomainSubpage({ domain, section, children }) {
  return (
    <>
      {domain === null ? null : <DomainHeader domain={domain} section={section} />}
      <RouteErrorBoundary key={`${domain}:${section}`}>
        <Suspense fallback={<RouteLoadingState />}>{children}</Suspense>
      </RouteErrorBoundary>
    </>
  );
}

export async function loadDelegationExitBundle(domain, request = defaultFetch, signal = undefined) {
  const normalizedDomain = domain.trim();
  if (normalizedDomain === "") {
    throw new Error("A monitored domain is required to load the exit bundle.");
  }
  const response = await request(`/api/v1/domains/${encodeURIComponent(normalizedDomain)}/exit`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (
    !response.ok ||
    body?.status !== "ok" ||
    body?.data?.bundle === null ||
    typeof body?.data?.bundle !== "object"
  ) {
    const error = new Error(
      body?.error?.message ??
        (response.ok
          ? "The exit bundle response was invalid."
          : `The request failed with ${response.status}.`),
    );
    throw Object.assign(error, { status: response.status, code: body?.error?.code ?? null });
  }
  return body.data.bundle;
}

function DelegationExitRoute({ domain }) {
  const [state, setState] = useState(
    /** @type {{status:string,bundle?:object, message?:string}} */ ({ status: "loading" }),
  );
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (domain === null) {
      setState({
        status: "error",
        message: "The monitored domain in this exit link is invalid.",
      });
      return undefined;
    }

    const controller = new globalThis.AbortController();
    let cancelled = false;
    setState({ status: "loading" });
    void loadDelegationExitBundle(domain, defaultFetch, controller.signal)
      .then((bundle) => {
        if (!cancelled) setState({ status: "ready", bundle });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        if (
          (error?.status === 404 && error?.code === "resource-not-found") ||
          error?.status === 503
        ) {
          setState({
            status: "absent",
            message:
              error instanceof Error
                ? error.message
                : "No delegated exit bundle is available for this domain.",
          });
          return;
        }
        setState({
          status: "error",
          message: error instanceof Error ? error.message : "The exit bundle could not be loaded.",
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, retryToken]);

  if (state.status === "loading") {
    return (
      <section className="grid min-w-0 gap-6 text-ink" data-screen="delegation-exit">
        <header className="grid gap-1 border-b border-border pb-5">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Exit and portability
          </p>
          <h1 className="text-lg font-semibold text-ink">
            Delegation exit{domain ? ` for ${domain}` : ""}
          </h1>
        </header>
        <RouteLoadingState label="Loading the delegation exit bundle" />
      </section>
    );
  }
  if (state.status === "absent") {
    return (
      <section className="grid min-w-0 gap-6 text-ink" data-screen="delegation-exit">
        <header className="grid gap-1 border-b border-border pb-5">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Exit and portability
          </p>
          <h1 className="text-lg font-semibold text-ink">
            Delegation exit{domain ? ` for ${domain}` : ""}
          </h1>
        </header>
        <section className="border-l-2 border-strong bg-surface px-6 py-4" role="status">
          <h2 className="text-sm font-semibold text-ink">No hosted policy exit bundle is active</h2>
          <p className="mt-1 text-sm text-ink-soft">
            {domain
              ? `No hosted MTA-STS policy or delegated exit bundle is configured for ${domain}. When a hosted policy is prepared for this domain, its self-hosting export bundle appears here.`
              : state.message}
          </p>
          {domain ? (
            <p className="mt-3 text-sm">
              <a
                className="font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                href={`/domains/${encodeURIComponent(domain)}`}
              >
                Return to {domain} overview
              </a>
            </p>
          ) : null}
        </section>
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section className="grid min-w-0 gap-6 text-ink" data-screen="delegation-exit">
        <header className="grid gap-1 border-b border-border pb-5">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Exit and portability
          </p>
          <h1 className="text-lg font-semibold text-ink">
            Delegation exit{domain ? ` for ${domain}` : ""}
          </h1>
        </header>
        <ErrorState
          title="Exit bundle could not load"
          action={
            domain === null ? null : (
              <Button
                aria-label="Retry loading the delegation exit bundle"
                onClick={() => setRetryToken((current) => current + 1)}
              >
                Retry
              </Button>
            )
          }
        >
          <p>{state.message}</p>
        </ErrorState>
      </section>
    );
  }
  return <DelegationExitPage bundle={state.bundle} />;
}

function domainFromExitPath(pathname) {
  const path = pathname.replace(/\/+$/, "") || "/";
  const match = path.match(/^\/domains\/([^/]+)\/exit$/u);
  if (match?.[1] === undefined) return null;
  try {
    const domain = decodeURIComponent(match[1]);
    return domain.trim() === "" ? null : domain;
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
        <Button intent="primary" onClick={() => globalThis.location?.reload()}>
          Reload view
        </Button>
      </ErrorState>
    );
  }
}

export function drawerFocusTarget(activeElement, container, focusable, shiftKey) {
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

export function selectedPolicyDomain(search) {
  const values = new globalThis.URLSearchParams(search).getAll("policyDomain");
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

export function readRememberedPolicyDomain(storage = undefined) {
  if (storage === null) return null;
  try {
    const target =
      storage ?? (typeof globalThis.window === "undefined" ? undefined : globalThis.localStorage);
    const value = target?.getItem(POLICY_DOMAIN_SCOPE_STORAGE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function writeRememberedPolicyDomain(domain, storage = undefined) {
  if (storage === null) return;
  try {
    const target =
      storage ?? (typeof globalThis.window === "undefined" ? undefined : globalThis.localStorage);
    if (domain === null) {
      target?.removeItem?.(POLICY_DOMAIN_SCOPE_STORAGE_KEY);
      return;
    }
    const normalized = typeof domain === "string" ? domain.trim() : "";
    if (normalized === "") return;
    target?.setItem(POLICY_DOMAIN_SCOPE_STORAGE_KEY, normalized);
  } catch {
    // A blocked storage API must not make an authenticated surface unusable.
  }
}

export function clearRememberedPolicyDomain(domain = undefined, storage = undefined) {
  if (storage === null) return;
  try {
    const target =
      storage ?? (typeof globalThis.window === "undefined" ? undefined : globalThis.localStorage);
    if (domain !== undefined) {
      const remembered = target?.getItem?.(POLICY_DOMAIN_SCOPE_STORAGE_KEY)?.trim().toLowerCase();
      if (remembered !== domain.trim().toLowerCase()) return;
    }
    target?.removeItem?.(POLICY_DOMAIN_SCOPE_STORAGE_KEY);
  } catch {
    // A blocked storage API must not make an authenticated surface unusable.
  }
}

export function resolvePolicyDomainScope(pathname, search, storage = undefined) {
  const normalizedPathname = pathname.replace(/\/+$/u, "") || "/";
  const selected = selectedPolicyDomain(search);
  const remembered = readRememberedPolicyDomain(storage);
  const policyDomain = selected ?? remembered;
  if (selected !== null || policyDomain === null || !domainScopeRoutes.has(normalizedPathname)) {
    return Object.freeze({ policyDomain, search, restored: false });
  }
  const parameters = new globalThis.URLSearchParams(search);
  parameters.set("policyDomain", policyDomain);
  return Object.freeze({
    policyDomain,
    search: `?${parameters.toString()}`,
    restored: true,
  });
}

export function domainSurfaceHref(path, policyDomain) {
  if (!["/reports", "/assessments", "/tls"].includes(path) || policyDomain === null) return path;
  return `${path}?policyDomain=${encodeURIComponent(policyDomain)}`;
}

export async function loadInstanceStatus(request = defaultFetch) {
  const response = await request("/api/v1/instance", {
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (
    !response.ok ||
    body?.status !== "ok" ||
    body.data === null ||
    typeof body.data !== "object" ||
    typeof body.data.demoMode !== "boolean"
  ) {
    throw new Error(body?.error?.message ?? "The instance response was invalid.");
  }
  return Object.freeze({ demoMode: body.data.demoMode });
}

export function hasDemoModeHint(document = globalThis.document) {
  return (
    document?.querySelector?.('meta[name="trustheader-demo-mode"]')?.getAttribute("content") ===
    "true"
  );
}

export function DemoModeBanner({ demoMode }) {
  if (!demoMode) return null;
  return (
    <div
      className="demo-mode-banner rounded-xl border border-warn"
      role="status"
      data-demo-mode="true"
    >
      <strong>Demo mode</strong>
      <span>Fictional evaluation data only. Do not use this instance for real reports.</span>
    </div>
  );
}

function findCurrentLabel(route) {
  if (route === "/search") return "Search";
  if (route === "/domains/:domain/exit") return "Exit and portability";
  if (route === "/not-found") return "Page not found";
  for (const group of navigation) {
    const item = group.items.find(
      (candidate) => candidate.match?.(route) ?? route === candidate.href,
    );
    if (item !== undefined) return item.label;
  }
  return "Overview";
}

function breadcrumbLabel(pathname, route) {
  if (!route.startsWith("/domains/:domain")) return <span>{findCurrentLabel(route)}</span>;
  const [, , encoded, section] = pathname.split("/");
  const label =
    DOMAIN_SECTIONS.find((item) => item.path === section)?.label ??
    (section === "exit" ? "Exit and portability" : "Records");
  try {
    return (
      <>
        <span>{decodeURIComponent(encoded)}</span>
        <CaretRightIcon weight="bold" aria-hidden="true" size={14} />
        <span>{label}</span>
      </>
    );
  } catch {
    return "Domains";
  }
}
function followLink(event) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const link = event.target.closest?.("a[href]");
  if (
    !link ||
    link.hasAttribute("download") ||
    (link.target && link.target !== "_self") ||
    link.origin !== globalThis.location.origin ||
    link.hash ||
    link.getAttribute("href").startsWith("#") ||
    resolveAppRoute(link.pathname) === "/not-found"
  )
    return;
  event.preventDefault();
  navigate(link.href);
}
