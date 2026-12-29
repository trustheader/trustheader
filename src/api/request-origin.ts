import type { JWTPayload } from "jose";

import { apiError } from "./http";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ACCESS_SESSION_COOKIE_NAME = "CF_Authorization";

/**
 * Enforce browser request-origin checks for authenticated state-changing API requests.
 *
 * Allows safe read-only methods, same-origin browser requests (`Origin` matching the
 * request origin and `Sec-Fetch-Site` equal to `same-origin` or omitted), and authorised
 * non-browser callers. Without browser origin headers, the cookie rule follows the
 * configured authentication mode. Service-token identities are exempt from that rule.
 */
export function enforceRequestOrigin(
  request: Request,
  identity: JWTPayload | undefined,
  genericOidc: boolean,
): Response | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;

  const requestOrigin = parseRequestOrigin(request.url);
  if (requestOrigin === null) {
    return rejectedOriginResponse();
  }

  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null && secFetchSite.trim().toLowerCase() !== "same-origin") {
    return rejectedOriginResponse();
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const parsedOrigin = parseStrictOrigin(originHeader);
    if (parsedOrigin === null || parsedOrigin !== requestOrigin) {
      return rejectedOriginResponse();
    }
    return null;
  }

  if (secFetchSite !== null) {
    return null;
  }

  if (hasBrowserSessionCookie(request, genericOidc) && !isServiceTokenIdentity(identity)) {
    return rejectedOriginResponse();
  }

  return null;
}

function rejectedOriginResponse(): Response {
  return apiError(403, "access-denied", "Request origin is not permitted");
}

function parseRequestOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

function parseStrictOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (
    trimmed === "" ||
    trimmed.toLowerCase() === "null" ||
    /[\s?#]/u.test(trimmed) ||
    trimmed.endsWith("/")
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (
      parsed.origin === "null" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function hasBrowserSessionCookie(request: Request, genericOidc: boolean): boolean {
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader === null) return false;
  if (genericOidc) return cookieHeader.trim() !== "";
  return cookieHeader.split(";").some((entry) => {
    const separator = entry.indexOf("=");
    return separator > 0 && entry.slice(0, separator).trim() === ACCESS_SESSION_COOKIE_NAME;
  });
}

function isServiceTokenIdentity(identity: JWTPayload | undefined): boolean {
  if (identity === undefined) return false;
  const hasCommonName =
    typeof identity.common_name === "string" && identity.common_name.trim() !== "";
  const hasEmail = typeof identity.email === "string" && identity.email.trim() !== "";
  const hasSubject = typeof identity.sub === "string" && identity.sub.trim() !== "";
  return hasCommonName && !hasEmail && !hasSubject;
}
