import { DOMAIN_SECTION_PATHS } from "./domain-sections.js";

const knownRoutes = new Set([
  "/",
  "/domains",
  "/domains/new",
  "/reports",
  "/assessments",
  "/sources",
  "/tls",
  "/alerts",
  "/scheduled-exports",
  "/data-export",
  "/rollout",
  "/diagnostics",
  "/roles",
  "/audit",
  "/usage",
  "/retention",
  "/incidents",
  "/registration",
  "/compliance",
  "/pending-changes",
  "/inbound",
  "/inbound/setup",
  "/inbound/signals",
  "/relay",
  "/spam-check",
  "/search",
  "/not-found",
]);

export function resolveAppRoute(pathname) {
  const path = pathname.replace(/\/+$/, "") || "/";

  if (knownRoutes.has(path)) return path;
  if (/^\/domains\/[^/]+\/exit$/u.test(path)) {
    return "/domains/:domain/exit";
  }
  const domainSection = /^\/domains\/[^/]+\/([^/]+)$/u.exec(path)?.[1];
  if (domainSection !== undefined && DOMAIN_SECTION_PATHS.has(domainSection)) {
    return "/domains/:domain/:section";
  }
  if (/^\/domains\/[^/]+$/u.test(path)) return "/domains/:domain";
  if (/^\/sources\/[^/]+$/u.test(path)) return "/sources/:source";
  if (/^\/inbound\/correspondents\/[^/]+$/u.test(path)) {
    return "/inbound/correspondents/:domain";
  }
  return "/not-found";
}

/** @public */
export function routeLabel(pathname) {
  const route = resolveAppRoute(pathname);

  if (route === "/" || route === "/domains" || route === "/domains/:domain/exit") {
    return route;
  }
  return "/domains/new";
}

/** With `replace`, Back skips the present address. Use it for a change of view on the same page. */
export function navigate(href, { replace = false } = {}) {
  if (replace) globalThis.history.replaceState(null, "", href);
  else globalThis.history.pushState(null, "", href);
  globalThis.dispatchEvent(new Event("console-navigation"));
}

export function isViewer(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.identity === "string" &&
    value.identity.trim() !== "" &&
    ["admin", "operator", "viewer"].includes(value.role)
  );
}
