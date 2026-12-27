import type { OverviewRepository } from "../features/overview";
import { projectOverview } from "../features/overview";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";
import { resolveApiViewer } from "./modules/viewer";

export const OVERVIEW_PATH = "/api/v1/overview";

export interface OverviewHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly overview?: OverviewRepository;
}

export async function handleOverviewRequest(
  request: Request,
  dependencies: OverviewHandlerDependencies,
): Promise<Response> {
  let payload: Awaited<ReturnType<typeof authenticateAccessRequest>>;
  try {
    payload = await authenticateAccessRequest(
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
  if (dependencies.overview === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const input = await dependencies.overview.load(requiredTenant(dependencies.tenantId));
    const viewer = await resolveApiViewer(payload, dependencies.accessEnvironment);
    return apiSuccess({
      overview: projectOverview(input),
      ...(viewer === null ? {} : { viewer }),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function requiredTenant(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("overview tenant ID is required");
  return tenantId;
}
