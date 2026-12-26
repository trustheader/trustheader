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

/** Decode a path segment without letting a malformed bookmark break the shell. */
export function decodeRouteSegment(segment) {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.trim() === "" ? null : decoded;
  } catch {
    return null;
  }
}

/** With `replace`, Back skips the present address. Use it for a change of view on the same page. */
export function navigate(href, { replace = false } = {}) {
  if (replace) globalThis.history.replaceState(null, "", href);
  else globalThis.history.pushState(null, "", href);
  globalThis.dispatchEvent(new Event("console-navigation"));
}

/** Change one setting on the current view without adding a Back stop. */
export function replaceViewParameter(pathname, search, name, value) {
  const params = new URLSearchParams(search);
  params.set(name, String(value));
  navigate(`${pathname}?${params}${globalThis.location?.hash ?? ""}`, { replace: true });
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
