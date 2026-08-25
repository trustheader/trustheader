import type { DiagnosticsRepository } from "../features/diagnostics";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { authorizationStatus, roleResolutionEnvironment } from "../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";

export const DIAGNOSTICS_PATH = "/api/v1/diagnostics";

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
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (request.body !== null || [...new URL(request.url).searchParams].length !== 0) {
    return apiError(400, "invalid-request", "Request is invalid");
  }

  const to = dependencies.now?.() ?? new Date();
  const from = new Date(to.getTime() - WINDOW_DAYS * 86_400_000);
  const previousFrom = new Date(from.getTime() - WINDOW_DAYS * 86_400_000);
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
    const [diagnostics, authorizationState] = await Promise.all([
      dependencies.diagnostics.load(tenantId, {
        from: from.toISOString(),
        to: to.toISOString(),
        previousFrom: previousFrom.toISOString(),
      }),
      authorizationStatus(authorization),
    ]);
    return apiSuccess({
      diagnostics: Object.freeze({
        window: Object.freeze({
          days: WINDOW_DAYS,
          from: from.toISOString(),
          to: to.toISOString(),
        }),
        ...authorizationState,
        ...diagnostics,
      }),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("diagnostics tenant ID is required");
  return tenantId;
}
