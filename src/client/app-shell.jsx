import { Toaster } from "@m7kni/ui";
import {
  ArrowsLeftRightIcon,
  BellIcon,
  BookOpenIcon,
  CalendarDotIcon,
  CaretDownIcon,
  CaretRightIcon,
  ClockCounterClockwiseIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  GitDiffIcon,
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
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { isInstanceCapabilities } from "../shared/instance-capabilities.ts";
import { documentationLink } from "./documentation-link.js";
import {
  InstanceCapabilitiesContext,
  isCapabilityUnavailable,
  SELFHOST_CAPABILITIES,
} from "./instance-capabilities.jsx";
import { requestData, useLoad, useSurface } from "./surface-shared.jsx";
import { DomainHeader } from "./domain-management/header.jsx";
import { DOMAIN_SECTIONS } from "./domain-sections.js";
import NotFoundPage from "./not-found.jsx";
import { decodeRouteSegment, isViewer, navigate, resolveAppRoute } from "./routes";
import { Avatar, Button, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { StatusAnnouncerProvider } from "./status-announcer.jsx";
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

/**
 * @type {{ label: string, items: {
 *   href: string,
 *   label: string,
 *   icon: import("@phosphor-icons/react").Icon,
 *   match?: (route: string) => boolean,
 *   inboundOnly?: boolean,
 *   capability?: import("../shared/instance-capabilities.ts").InstanceCapabilityKey,
 *   target?: string,
 *   rel?: string,
 * }[] }[]}
 */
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
      { href: "/relay", label: "Relay", icon: ArrowsLeftRightIcon, capability: "relay" },
    ],
  },
  {
    label: "Tools",
    items: [
      { href: "/spam-check", label: "Spam check", icon: ShieldCheckIcon },
      { href: "/diagnostics", label: "Diagnostics", icon: PulseIcon },
      { ...documentationLink(), label: "Documentation", icon: BookOpenIcon },
    ],
  },
  {
    label: "Administration",
    items: [
      { href: "/roles", label: "Access and roles", icon: UsersThreeIcon },
      { href: "/audit", label: "Audit log", icon: ListMagnifyingGlassIcon },
      { href: "/usage", label: "Storage and usage", icon: DatabaseIcon },
      { href: "/retention", label: "Retention", icon: ClockCounterClockwiseIcon },
      {
        href: "/pending-changes",
        label: "Pending changes",
        icon: GitDiffIcon,
        capability: "pending_changes",
      },
    ],
  },
];

const drawerId = "application-navigation";
const drawerFocusableSelector =
  'a[href], button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const domainScopeRoutes = new Set(["/reports", "/assessments", "/tls"]);

export const POLICY_DOMAIN_SCOPE_STORAGE_KEY = "trustheader-policy-domain-scope";

export default function AppShell({
  pathname: initialPath = "/",
  search: initialSearch = "",
  instanceRequest = defaultFetch,
  inboundNavigationVisible = false,
  capabilities: initialCapabilities = undefined,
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
  const capabilitiesHint = hasCapabilitiesHint();
  const shouldLoadInstance = hasDemoModeHint() || capabilitiesHint;
  const instance = useLoad(
    useMemo(
      () => (shouldLoadInstance ? (signal) => loadInstanceStatus(instanceRequest, signal) : null),
      [instanceRequest, shouldLoadInstance],
    ),
  );
  const demoMode = instance.data?.demoMode === true;
  const capabilities =
    initialCapabilities !== undefined
      ? initialCapabilities
      : capabilitiesHint
        ? (instance.data?.capabilities ?? SELFHOST_CAPABILITIES)
        : (instance.data?.capabilities ?? null);
  const [viewer, setViewer] = useState(null);
  const sidebarRef = useRef(null);
  const navigationTriggerRef = useRef(null);
  const sidebarWasOpen = useRef(false);
  const route = resolveAppRoute(pathname);
  const domains = useSurface(domainScopeRoutes.has(route) ? "/api/v1/domains" : null);
  // Detail views confirm their own domain using the data they already load.
  const [rememberedDomain, setRememberedDomain] = useState(readRememberedPolicyDomain);
  const rememberDomain = useCallback((domain) => {
    writeRememberedPolicyDomain(domain);
    setRememberedDomain(domain);
  }, []);
  const forgetDomain = useCallback((domain) => {
    clearRememberedPolicyDomain(domain);
    setRememberedDomain((current) =>
      current?.toLowerCase() === domain.trim().toLowerCase() ? null : current,
    );
  }, []);
  const domainScope = resolvePolicyDomainScope(pathname, search, undefined, rememberedDomain);
  const policyDomain = domainScope.policyDomain;
  const currentLabel = breadcrumbLabel(pathname, route);
  const pageTitle = resolvePageTitle(pathname, route, search);
  // Keep the mounted view for changes to its tab or range, but still reset it on a domain or
  // filter change. Rollout, Sources and Alerts follow their own query string.
  const viewSearch = domainScopeRoutes.has(route)
    ? monitoringViewSearch(route, domainScope.search)
    : domainScope.search;
  const routeKey =
    route === "/rollout" || route === "/sources" || route === "/alerts"
      ? route
      : `${route === "/domains/:domain/:section" ? route : pathname}:${viewSearch}`;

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
  // The overview reports its own viewer. Elsewhere it is read once through the lightweight viewer
  // endpoint and kept for every page. A failed read leaves the explicit unavailable state in place.
  const readViewer = useCallback(async (signal) => {
    const loaded = await loadViewerIdentity(defaultFetch, signal);
    if (!signal.aborted) setViewer(loaded);
  }, []);
  useLoad(awayFromOverview && viewer === null ? readViewer : null);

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
    if (!domainScope.restored || globalThis.history?.replaceState === undefined) return;
    const hash = globalThis.location?.hash ?? "";
    globalThis.history.replaceState(
      globalThis.history.state,
      "",
      `${pathname}${domainScope.search}${hash}`,
    );
    setLocation({ pathname, search: domainScope.search });
  }, [domainScope.restored, domainScope.search, pathname]);
  useEffect(() => {
    // Keep this aligned with the drawer breakpoint in console.css.
    const desktop = globalThis.window.matchMedia("(min-width: 1024px)");
    function closeAtDesktop(event) {
      if (event.matches) setSidebarOpen(false);
    }
    desktop.addEventListener("change", closeAtDesktop);
    return () => desktop.removeEventListener("change", closeAtDesktop);
  }, []);
  useEffect(() => {
    if (sidebarOpen) {
      sidebarRef.current?.focus();
    } else if (sidebarWasOpen.current) {
      navigationTriggerRef.current?.focus();
    }
    sidebarWasOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  const focusSearch = route === "/alerts" ? "" : domainScopeRoutes.has(route) ? viewSearch : search;
  const previousPage = useRef({ pathname, focusSearch });
  useEffect(() => {
    if (
      previousPage.current.pathname === pathname &&
      previousPage.current.focusSearch === focusSearch
    )
      return;
    previousPage.current = { pathname, focusSearch };
    if (!main.current?.contains(document.activeElement))
      main.current?.focus({ preventScroll: true });
    main.current?.scrollTo(0, 0);
  }, [pathname, focusSearch]);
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

  const shell = (
    <div className="app" data-theme={resolvedTheme}>
      <title>{pageTitle}</title>
      <a className="skip-link" href="#main-content" inert={sidebarOpen ? true : undefined}>
        Skip to main content
      </a>
      <div
        id={drawerId}
        ref={sidebarRef}
        tabIndex={-1}
        className={`app-sidebar ${sidebarOpen ? "app-sidebar-open" : ""}`}
        role={sidebarOpen ? "dialog" : "complementary"}
        aria-modal={sidebarOpen ? true : undefined}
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
                    .filter(
                      (item) =>
                        (!item.inboundOnly || inboundNavigationVisible) &&
                        (!item.capability ||
                          !isCapabilityUnavailable(capabilities, item.capability)),
                    )
                    .map((item) => {
                      const active = item.match?.(route) ?? route === item.href;
                      const href = domainSurfaceHref(item.href, policyDomain);
                      const Icon = item.icon;
                      return (
                        <li key={item.href}>
                          <a
                            aria-current={active ? "page" : undefined}
                            href={href}
                            rel={item.rel}
                            target={item.target}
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
          <Avatar name={viewer?.identity ?? "Access"} />
          <div className="min-w-0 wrap-anywhere">
            {viewer === null ? (
              <span>Identity unavailable</span>
            ) : (
              <>
                <strong className="font-mono" data-sidebar-identity="true">
                  {viewer.identity}
                </strong>
                <span className="capitalize" data-sidebar-role="true">
                  {viewer.role}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {sidebarOpen ? (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      ) : null}

      <div className="app-column" inert={sidebarOpen ? true : undefined}>
        <Toaster
          closeButton
          duration={4000}
          visibleToasts={2}
          toastOptions={{
            classNames: {
              toast: "cn-toast font-sans",
              closeButton: "min-h-9 min-w-9 focus-visible:outline-3 focus-visible:outline-ring",
            },
            closeButtonAriaLabel: "Dismiss notification",
          }}
        />
        <DemoModeBanner demoMode={demoMode} />
        <header className="app-topbar">
          <div className="topbar-inner">
            <button
              ref={navigationTriggerRef}
              className="navigation-trigger"
              type="button"
              aria-label="Open navigation"
              aria-controls={drawerId}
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
              {route === "/" ? <OverviewPage onViewer={setViewer} /> : null}
              {route === "/domains/:domain/exit" ? (
                <DomainExitRoute pathname={pathname} onDomainScope={rememberDomain} />
              ) : null}
              {route === "/domains" || route === "/domains/new" || route === "/domains/:domain" ? (
                <DomainManagement
                  key={pathname}
                  pathname={pathname}
                  onDomainScope={rememberDomain}
                  onDomainRemoved={forgetDomain}
                />
              ) : null}
              {route === "/domains/:domain/:section" ? (
                <DomainSectionRoute
                  pathname={pathname}
                  search={domainScope.search}
                  onDomainScope={rememberDomain}
                  canManageSelectors={viewer?.role === "admin" || viewer?.role === "operator"}
                />
              ) : null}
              {route === "/reports" ? (
                <ReportSurfacePage
                  domains={domains}
                  onDomainScope={rememberDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/assessments" ? (
                <AssessmentSurfacePage
                  domains={domains}
                  onDomainScope={rememberDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/sources" ? <SourceInventoryPage search={search} /> : null}
              {route === "/sources/:source" ? (
                <SourceDrilldownPage pathname={pathname} search={search} />
              ) : null}
              {route === "/tls" ? (
                <TlsSurfacePage
                  domains={domains}
                  onDomainScope={rememberDomain}
                  search={domainScope.search}
                />
              ) : null}
              {route === "/alerts" ? <AlertsPage search={search} /> : null}
              {route === "/scheduled-exports" ? <ScheduledExportsPage /> : null}
              {route === "/data-export" ? <BulkExportPage /> : null}
              {route === "/rollout" ? (
                <RolloutPage search={search} onDomainScope={rememberDomain} />
              ) : null}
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
              {route === "/inbound/setup" ? (
                <InboundSetupPage
                  canEditRoute={viewer?.role === "admin" || viewer?.role === "operator"}
                />
              ) : null}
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
  return (
    <InstanceCapabilitiesContext.Provider value={capabilities}>
      <StatusAnnouncerProvider>{shell}</StatusAnnouncerProvider>
    </InstanceCapabilitiesContext.Provider>
  );
}

function InboundCorrespondentRoute({ pathname }) {
  const domain = decodeRouteSegment(pathname.split("/")[3])?.trim().toLowerCase();
  return domain === undefined ? <NotFoundPage /> : <InboundCorrespondentPage domain={domain} />;
}

function DomainSectionRoute({ pathname, search = "", onDomainScope, canManageSelectors }) {
  const match = /^\/domains\/([^/]+)\/([^/]+)$/u.exec(pathname.replace(/\/+$/, ""));
  if (match === null) return <NotFoundPage />;
  const domain = decodeRouteSegment(match[1])?.trim().toLowerCase();
  const section = DOMAIN_SECTIONS.find(({ path }) => path === match[2]);
  const Page = section === undefined ? undefined : domainSectionPages.get(section.path);
  if (domain === undefined || Page === undefined) return <NotFoundPage />;
  return (
    <DomainSubpage domain={domain} section={section.path} onDomainScope={onDomainScope}>
      <Page
        domain={domain}
        pathname={pathname}
        search={search}
        {...(section.path === "dkim-keys" ? { canManageSelectors } : {})}
      />
    </DomainSubpage>
  );
}

function DomainExitRoute({ pathname, onDomainScope }) {
  const domain = domainFromExitPath(pathname);
  return (
    <DomainSubpage domain={domain} section="exit" onDomainScope={onDomainScope}>
      <DelegationExitRoute domain={domain} />
    </DomainSubpage>
  );
}

function DomainSubpage({ domain, section, onDomainScope, children }) {
  return (
    <>
      {domain === null ? null : (
        <DomainHeader domain={domain} section={section} onDomainScope={onDomainScope} />
      )}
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

/** A domain with no hosted policy has no bundle. That is a state to show, not a failure. */
async function loadExitState(domain, signal) {
  if (domain === null) throw new Error("The monitored domain in this exit link is invalid.");
  try {
    return { bundle: await loadDelegationExitBundle(domain, defaultFetch, signal) };
  } catch (error) {
    if ((error?.status === 404 && error?.code === "resource-not-found") || error?.status === 503) {
      return { bundle: null, message: error.message };
    }
    throw error;
  }
}

function DelegationExitRoute({ domain }) {
  const state = useLoad(useCallback((signal) => loadExitState(domain, signal), [domain]));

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
  if (state.status === "ready" && state.data.bundle === null) {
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
              : state.data.message}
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
              <Button aria-label="Retry loading the delegation exit bundle" onClick={state.retry}>
                Retry
              </Button>
            )
          }
        >
          <p>{state.detail}</p>
        </ErrorState>
      </section>
    );
  }
  return <DelegationExitPage bundle={state.data.bundle} />;
}

function domainFromExitPath(pathname) {
  const path = pathname.replace(/\/+$/, "") || "/";
  const match = path.match(/^\/domains\/([^/]+)\/exit$/u);
  return decodeRouteSegment(match?.[1]);
}

export class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failure: null };
  }

  static getDerivedStateFromError(error) {
    const chunk =
      error?.name === "ChunkLoadError" ||
      /^(?:failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css)/iu.test(
        error?.message ?? "",
      );
    return { failure: chunk ? "chunk" : "runtime" };
  }

  componentDidMount() {
    // The entry title covers the wait for React. Once mounted, only the route or fallback owns it.
    if (this.props.root === true) document.getElementById("console-entry-title")?.remove();
  }

  render() {
    if (this.state.failure === null) return this.props.children;
    const root = this.props.root === true;
    const title = root ? "Unable to open TrustHeader" : "Unable to load this view";
    const detail = root
      ? "The application stopped unexpectedly."
      : this.state.failure === "chunk"
        ? "The view bundle could not be loaded."
        : "The view stopped unexpectedly.";
    const fallback = (
      <ErrorState
        title={title}
        action={
          <Button intent="primary" onClick={() => globalThis.location?.reload()}>
            {root ? "Reload application" : "Reload view"}
          </Button>
        }
      >
        <p>{detail} Reload to try again.</p>
      </ErrorState>
    );
    return root ? (
      <main className="main-content">
        <title>{`${title} | TrustHeader`}</title>
        {fallback}
      </main>
    ) : (
      fallback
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

function monitoringViewSearch(route, search) {
  const params = new URLSearchParams(search);
  params.delete(route === "/reports" ? "tab" : "rangeDays");
  return params.toString();
}

export function resolvePolicyDomainScope(
  pathname,
  search,
  storage = undefined,
  remembered = readRememberedPolicyDomain(storage),
) {
  const route = resolveAppRoute(pathname);
  const selected = domainScopeRoutes.has(route) ? selectedPolicyDomain(search) : null;
  const policyDomain = selected ?? remembered;
  if (selected !== null || policyDomain === null || !domainScopeRoutes.has(route)) {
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

export async function loadViewerIdentity(request = defaultFetch, signal = undefined) {
  const { viewer } = await requestData("/api/v1/viewer", {
    request,
    signal,
    validate: (data) => isViewer(data?.viewer),
  });
  return viewer;
}

export async function loadInstanceStatus(request = defaultFetch, signal = undefined) {
  const response = await request("/api/v1/instance", {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (
    !response.ok ||
    body?.status !== "ok" ||
    body.data === null ||
    typeof body.data !== "object" ||
    typeof body.data.demoMode !== "boolean" ||
    (body.data.capabilities !== undefined && !isInstanceCapabilities(body.data.capabilities))
  ) {
    throw new Error(body?.error?.message ?? "The instance response was invalid.");
  }
  if (body.data.capabilities === undefined) {
    return Object.freeze({ demoMode: body.data.demoMode });
  }
  return Object.freeze({
    demoMode: body.data.demoMode,
    capabilities: Object.freeze({ ...body.data.capabilities }),
  });
}

export function hasDemoModeHint(document = globalThis.document) {
  return (
    document?.querySelector?.('meta[name="trustheader-demo-mode"]')?.getAttribute("content") ===
    "true"
  );
}

export function hasCapabilitiesHint(document = globalThis.document) {
  return (
    document?.querySelector?.('meta[name="trustheader-capabilities"]')?.getAttribute("content") ===
    "restricted"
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

const standaloneRouteLabels = new Map([
  ["/domains/new", "Add domain"],
  ["/inbound/setup", "Inbound setup"],
  ["/inbound/signals", "Inbound signals"],
  ["/inbound/correspondents/:domain", "Inbound correspondent"],
  ["/search", "Search"],
  ["/not-found", "Page not found"],
]);

function findCurrentLabel(route) {
  const label = standaloneRouteLabels.get(route);
  if (label !== undefined) return label;
  for (const group of navigation) {
    const item = group.items.find(
      (candidate) => candidate.match?.(route) ?? route === candidate.href,
    );
    if (item !== undefined) return item.label;
  }
  return "Overview";
}

function domainDetailLabel(section) {
  return (
    DOMAIN_SECTIONS.find((item) => item.path === section)?.label ??
    (section === "exit" ? "Exit and portability" : "Records")
  );
}

function resolvePageTitle(pathname, route, search) {
  const [, , primary, secondary] = pathname.split("/");
  const isDomainDetail = route.startsWith("/domains/:domain");
  const label = isDomainDetail ? domainDetailLabel(secondary) : findCurrentLabel(route);
  let identifier = null;
  if (isDomainDetail || route === "/sources/:source") identifier = decodeRouteSegment(primary);
  if (route === "/inbound/correspondents/:domain") identifier = decodeRouteSegment(secondary);
  if (route === "/rollout") identifier = new URLSearchParams(search).get("domain")?.trim() || null;
  return `${identifier === null ? label : `${label}: ${identifier}`} | TrustHeader`;
}

function breadcrumbLabel(pathname, route) {
  if (!route.startsWith("/domains/:domain")) return <span>{findCurrentLabel(route)}</span>;
  const [, , encoded, section] = pathname.split("/");
  const domain = decodeRouteSegment(encoded);
  if (domain === null) return "Domains";
  return (
    <>
      <span>{domain}</span>
      <CaretRightIcon weight="bold" aria-hidden="true" size={14} />
      <span>{domainDetailLabel(section)}</span>
    </>
  );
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
