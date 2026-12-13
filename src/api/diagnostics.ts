import type { DiagnosticsRepository } from "../features/diagnostics";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import {
  accessAuthorizationFromPayload,
  authorizationStatus,
  roleResolutionEnvironment,
} from "../security/roles";
import { diagnosticsDayWindowFor } from "../storage/diagnostics-counters";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";

export const DIAGNOSTICS_PATH = "/api/v1/diagnostics";
export const DIAGNOSTICS_COUNTER_REBUILD_PATH = "/api/v1/diagnostics/counters/rebuild";

export interface DiagnosticsHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly diagnostics?: DiagnosticsRepository;
  readonly now?: () => Date;
}

const WINDOW_DAYS = 30;

export async function handleDiagnosticsRequest(
  request: Request,
  dependencies: DiagnosticsHandlerDependencies,
): Promise<Response> {
  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const url = new URL(request.url);
  if (url.pathname === DIAGNOSTICS_PATH) {
    if (request.method !== "GET") {
      return apiError(405, "method-not-allowed", "Method not allowed", {
        allow: "GET",
      });
    }
  } else if (url.pathname === DIAGNOSTICS_COUNTER_REBUILD_PATH) {
    if (request.method !== "POST") {
      return apiError(405, "method-not-allowed", "Method not allowed", {
        allow: "POST",
      });
    }
  } else {
    return apiError(404, "route-not-found", "API route not found");
  }
  if (
    (request.method === "GET" && request.body !== null) ||
    (request.method === "POST" && hasRequestBody(request)) ||
    [...url.searchParams].length !== 0
  ) {
    return apiError(400, "invalid-request", "Request is invalid");
  }

  if (dependencies.diagnostics === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  let tenantId: string;
  try {
    tenantId = requiredTenant(dependencies.tenantId);
  } catch {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const authorization = roleResolutionEnvironment(dependencies.accessEnvironment);
    if (authorization === null) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const dayWindow = diagnosticsDayWindowFor(dependencies.now?.() ?? new Date(), WINDOW_DAYS);
    const window = {
      from: midnightIso(dayWindow.fromDay),
      to: midnightIso(dayWindow.toDay),
      previousFrom: midnightIso(dayWindow.previousFromDay),
    };
    if (request.method === "POST") {
      if (accessAuthorizationFromPayload(identity)?.role !== "admin") {
        return apiError(403, "access-denied", "Access denied");
      }
      const rebuilt = await dependencies.diagnostics.rebuild(
        tenantId,
        dayWindow.previousFromDay,
        dayWindow.toDay,
      );
      return apiSuccess({
        diagnosticsCounters: Object.freeze({
          window: Object.freeze(dayWindow),
          ...rebuilt,
        }),
      });
    }
    const [diagnostics, authorizationState] = await Promise.all([
      dependencies.diagnostics.load(tenantId, window),
      authorizationStatus(authorization),
    ]);
    return apiSuccess({
      diagnostics: Object.freeze({
        window: Object.freeze({
          days: WINDOW_DAYS,
          from: window.from,
          to: window.to,
        }),
        ...authorizationState,
        ...diagnostics,
      }),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function midnightIso(day: string): string {
  return `${day}T00:00:00.000Z`;
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("diagnostics tenant ID is required");
  return tenantId;
}
