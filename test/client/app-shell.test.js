import { readFileSync } from "node:fs";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import AppShell, {
  drawerFocusTarget,
  loadDelegationExitBundle,
  loadViewerIdentity,
  navigation,
  RouteErrorBoundary,
} from "../../src/client/app-shell.jsx";
import { expectPublishedDocsLink } from "../support/published-docs-link.js";

const appShellSource = readFileSync(
  new URL("../../src/client/app-shell.jsx", import.meta.url),
  "utf8",
);

import { resolveAppRoute } from "../../src/client/routes.js";

describe("authenticated application shell", () => {
  it("identifies the current domain and section in the breadcrumb", () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, { pathname: "/domains/example.invalid/probe" }),
    );
    const crumb = markup.match(/aria-label="Breadcrumb".*?<\/nav>/u)?.[0];
    expect(crumb).toContain("example.invalid");
    expect(crumb).toContain("Authentication probe");
  });

  it("titles console routes with the current view and detail identifier", () => {
    for (const [pathname, title] of [
      ["/", "Overview"],
      ["/reports", "Reports"],
      ["/domains/new", "Add domain"],
      ["/search", "Search"],
      ["/inbound/setup", "Inbound setup"],
      ["/inbound/signals", "Inbound signals"],
      ["/domains/example%2Einvalid/", "Records: example.invalid"],
      ["/domains/example.invalid/probe/", "Authentication probe: example.invalid"],
      ["/domains/example.invalid/exit", "Exit and portability: example.invalid"],
      ["/sources/2001%3Adb8%3A%3A1", "Sources: 2001:db8::1"],
      ["/inbound/correspondents/example.invalid", "Inbound correspondent: example.invalid"],
      ["/sources/%", "Sources"],
      ["/domains/%/probe", "Authentication probe"],
      ["/unknown", "Page not found"],
    ]) {
      const markup = renderToStaticMarkup(createElement(AppShell, { pathname }));
      expect(markup.match(/<title>([^<]*)<\/title>/u)?.[1], pathname).toBe(
        `${title} | TrustHeader`,
      );
    }
  });

  it("keeps every destination while regrouping navigation into the v2 sections", () => {
    expect(navigation.map((group) => group.label)).toEqual([
      "Monitoring",
      "Policy",
      "Automation",
      "Tools",
      "Administration",
    ]);
    expect(navigation.flatMap((group) => group.items.map((item) => item.href))).toEqual([
      "/",
      "/domains",
      "/reports",
      "/assessments",
      "/sources",
      "/tls",
      "/incidents",
      "/registration",
      "/inbound",
      "/rollout",
      "/compliance",
      "/alerts",
      "/scheduled-exports",
      "/data-export",
      "/relay",
      "/spam-check",
      "/diagnostics",
      "https://docs.trustheader.app/",
      "/roles",
      "/audit",
      "/usage",
      "/retention",
      "/pending-changes",
    ]);
  });

  it("gives each navigation destination a distinct icon", () => {
    const destinations = navigation.flatMap((group) => group.items);
    expect(new Set(destinations.map(({ icon }) => icon)).size).toBe(destinations.length);
  });

  it("mounts the first-run and domain-management SPA paths", () => {
    expect(resolveAppRoute("/")).toBe("/");
    expect(resolveAppRoute("/domains")).toBe("/domains");
    expect(resolveAppRoute("/domains/new")).toBe("/domains/new");
    expect(resolveAppRoute("/domains/example.invalid")).toBe("/domains/:domain");
    expect(resolveAppRoute("/domains/example.invalid/exit")).toBe("/domains/:domain/exit");
    expect(resolveAppRoute("/reports")).toBe("/reports");
    expect(resolveAppRoute("/assessments")).toBe("/assessments");
    expect(resolveAppRoute("/sources")).toBe("/sources");
    expect(resolveAppRoute("/sources/2001%3Adb8%3A%3A1")).toBe("/sources/:source");
    expect(resolveAppRoute("/tls")).toBe("/tls");
    expect(resolveAppRoute("/alerts")).toBe("/alerts");
    expect(resolveAppRoute("/scheduled-exports")).toBe("/scheduled-exports");
    expect(resolveAppRoute("/data-export")).toBe("/data-export");
    expect(resolveAppRoute("/rollout")).toBe("/rollout");
    expect(resolveAppRoute("/diagnostics")).toBe("/diagnostics");
    expect(resolveAppRoute("/a-bookmark-with-a-typo")).toBe("/not-found");
    expect(resolveAppRoute("/domains/example.invalid/unknown-section")).toBe("/not-found");
    expect(resolveAppRoute("/sources/192.0.2.1/unknown-section")).toBe("/not-found");
  });

  it("mounts every read surface behind the authenticated SPA shell", () => {
    for (const [pathname, search] of [
      ["/reports", "?policyDomain=example.invalid"],
      ["/assessments", "?policyDomain=example.invalid"],
      ["/sources", ""],
      ["/sources/192.0.2.1", ""],
      ["/tls", "?policyDomain=example.invalid"],
      ["/alerts", ""],
      ["/scheduled-exports", ""],
      ["/data-export", ""],
    ]) {
      const markup = renderToStaticMarkup(createElement(AppShell, { pathname, search }));

      expect(markup).toContain("Loading this view");
      expect(markup).toContain('href="/reports');
      expect(markup).toContain('href="/assessments');
      expect(markup).toContain('href="/sources"');
      expect(markup).toContain('href="/tls');
      expect(markup).toContain('href="/alerts"');
      expect(markup).toContain('href="/scheduled-exports"');
      expect(markup).toContain('href="/data-export"');
    }
  });

  it("does not query a domain surface without an explicit domain", () => {
    const markup = renderToStaticMarkup(createElement(AppShell, { pathname: "/reports" }));

    expect(markup).toContain("Loading this view");
  });

  it("renders a named not-found state for malformed encoded dynamic routes", () => {
    for (const pathname of ["/domains/%/dns", "/inbound/correspondents/%"]) {
      const markup = renderToStaticMarkup(createElement(AppShell, { pathname }));

      expect(markup).toContain('data-screen="not-found"');
      expect(markup).toContain("Page not found");
      expect(markup).not.toContain("Loading this view");
    }
  });

  it("preserves the selected policy domain across domain-scoped navigation", () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, {
        pathname: "/reports",
        search: "?policyDomain=Example.Invalid",
      }),
    );

    expect(markup).toContain('href="/reports?policyDomain=Example.Invalid"');
    expect(markup).toContain('href="/assessments?policyDomain=Example.Invalid"');
    expect(markup).toContain('href="/tls?policyDomain=Example.Invalid"');
  });

  it("renders the accessible overview route while stored data loads", () => {
    const markup = renderToStaticMarkup(createElement(AppShell, { pathname: "/" }));

    expect(markup).toContain("Skip to main content");
    expect(markup).toContain('aria-label="Primary navigation"');
    expect(markup).toContain("Loading this view");
    expect(markup).toContain("TrustHeader");
    expect(markup).toContain('aria-label="Open navigation"');
    expect(markup).toContain("Monitoring");
    expect(markup).toContain("Policy");
    expect(markup).toContain("Automation");
    expect(markup).toContain("Tools");
    expect(markup).toContain("Administration");
  });

  it("links to the published docs from primary navigation", () => {
    const markup = renderToStaticMarkup(createElement(AppShell, { pathname: "/diagnostics" }));
    const nav = markup.match(/<nav\b[^>]*aria-label="Primary navigation"[^>]*>.*?<\/nav>/u);
    expectPublishedDocsLink(nav?.[0] ?? "", "index.md");
  });

  it("renders the skip link before application navigation", () => {
    const markup = renderToStaticMarkup(createElement(AppShell));
    const skip = markup.indexOf('href="#main-content"');
    expect(skip).toBeGreaterThanOrEqual(0);
    expect(markup.indexOf('aria-label="Application navigation"')).toBeGreaterThan(skip);
  });

  it("presents a functional keyboard-reachable global search link", () => {
    const markup = renderToStaticMarkup(createElement(AppShell, { pathname: "/" }));

    expect(markup).toContain('href="/search"');
    expect(markup).toContain('aria-label="Search"');
    expect(markup).not.toContain('aria-disabled="true"');
  });

  it("points the navigation trigger at the sidebar", () => {
    const markup = renderToStaticMarkup(createElement(AppShell));
    const trigger = markup.match(/<button\b[^>]*aria-label="Open navigation"[^>]*>/u)?.[0];
    const controlledId = trigger?.match(/aria-controls="([^"]+)"/u)?.[1];
    expect(controlledId, "navigation trigger must name the drawer with aria-controls").toBeTruthy();
    expect(markup.match(/<\w+\b[^>]*aria-label="Application navigation"[^>]*>/u)?.[0]).toContain(
      `id="${controlledId}"`,
    );
  });

  it("wraps keyboard focus within the narrow navigation drawer", () => {
    const first = { focus: () => undefined };
    const middle = { focus: () => undefined };
    const last = { focus: () => undefined };
    const inside = new Set([first, middle, last]);
    const container = { contains: (element) => inside.has(element) };
    const focusable = [first, middle, last];

    expect(drawerFocusTarget(last, container, focusable, false)).toBe(first);
    expect(drawerFocusTarget(first, container, focusable, true)).toBe(last);
    expect(drawerFocusTarget(middle, container, focusable, false)).toBeNull();
    expect(drawerFocusTarget({}, container, focusable, false)).toBe(first);
    expect(drawerFocusTarget({}, container, focusable, true)).toBe(last);
  });

  it("keeps a visible loading state while the domain-management chunk loads", () => {
    const markup = renderToStaticMarkup(createElement(AppShell, { pathname: "/domains/new" }));

    expect(markup).toContain("Loading this view");
    expect(markup).toContain("The authenticated view is loading.");
  });

  it("remounts domain management when the selected route changes", () => {
    const invocation = appShellSource.match(/<DomainManagement[^>]*\/>/u)?.[0];

    expect(invocation).toBeDefined();
    expect(invocation).toContain("key={pathname}");
    expect(invocation).toContain("pathname={pathname}");
  });

  it("keeps the delegation exit route behind the authenticated shell while its bundle loads", () => {
    const markup = renderToStaticMarkup(
      createElement(AppShell, {
        pathname: "/domains/example.invalid/exit",
      }),
    );

    expect(markup).toContain("Loading the delegation exit bundle");
    expect(markup).toContain("The authenticated view is loading.");
    expect(markup).toContain("<span>Exit and portability</span>");
  });

  it("distinguishes route render errors from lazy chunk failures without exposing details", () => {
    const renderFailure = (error) => {
      const boundary = new RouteErrorBoundary({ children: null });
      boundary.state = RouteErrorBoundary.getDerivedStateFromError(error);
      return renderToStaticMarkup(boundary.render());
    };
    const runtime = renderFailure(new TypeError("Synthetic runtime failure"));
    const chunk = renderFailure(
      new TypeError("Failed to fetch dynamically imported module: /asset.js"),
    );

    expect(runtime).toContain("The view stopped unexpectedly.");
    expect(chunk).toContain("The view bundle could not be loaded.");
    for (const markup of [runtime, chunk]) {
      expect(markup).toContain("Unable to load this view");
      expect(markup).toContain("Reload view");
      expect(markup).not.toContain("Synthetic runtime failure");
      expect(markup).not.toContain("/asset.js");
    }
  });
});

describe("delegation exit bundle loader", () => {
  it("requests the encoded domain and consumes the exact success envelope", async () => {
    const bundle = {
      domain: "customer.example.invalid",
      requiresPlatformCooperation: false,
    };
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "ok", data: { bundle } }),
      };
    };

    await expect(loadDelegationExitBundle("customer.example.invalid", request)).resolves.toEqual(
      bundle,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/v1/domains/customer.example.invalid/exit");
    expect(calls[0].options).toEqual({
      headers: { accept: "application/json" },
    });
  });

  it("rejects a successful response without a bundle object", async () => {
    const request = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: "ok", data: {} }),
    });

    await expect(loadDelegationExitBundle("customer.example.invalid", request)).rejects.toThrow(
      "exit bundle response was invalid",
    );
  });
});

describe("viewer identity loader", () => {
  it("loads the verified viewer identity and role from /api/v1/viewer", async () => {
    const calls = [];
    const request = async (path, options) => {
      calls.push({ path, options });
      return new Response(
        JSON.stringify({
          apiVersion: "v1",
          status: "ok",
          data: { viewer: { identity: "operator@example.invalid", role: "operator" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await expect(loadViewerIdentity(request)).resolves.toEqual({
      identity: "operator@example.invalid",
      role: "operator",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/v1/viewer");
  });

  it("rejects a response without a valid viewer object", async () => {
    const request = async () =>
      new Response(JSON.stringify({ apiVersion: "v1", status: "ok", data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    await expect(loadViewerIdentity(request)).rejects.toThrow("unexpected response");
  });
});
