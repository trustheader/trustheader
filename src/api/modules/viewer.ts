import type { JWTPayload } from "jose";

import { type AccessEnvironment, authenticateAccessRequest } from "../../security/access";
import {
  type AccessRole,
  accessAuthorizationFromPayload,
  identityKeyFromAccessPayload,
  resolveAccessAuthorization,
  roleResolutionEnvironment,
} from "../../security/roles";
import {
  type ApiHandlerDependencies,
  type ApiRouteDescriptor,
  apiMethodNotAllowed,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const VIEWER_PATH = "/api/v1/viewer";
export const routes = [
  { method: "GET", path: "/api/v1/viewer", access: "with-role", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export interface ApiViewer {
  readonly identity: string;
  readonly role: AccessRole;
}

export async function resolveApiViewer(
  payload: JWTPayload,
  accessEnvironment: AccessEnvironment,
): Promise<ApiViewer | null> {
  const cached = accessAuthorizationFromPayload(payload);
  if (cached !== null) {
    return { identity: cached.identityKey, role: cached.role };
  }
  const roles = roleResolutionEnvironment(accessEnvironment);
  if (roles === null || identityKeyFromAccessPayload(payload) === null) {
    return null;
  }
  const authorization = await resolveAccessAuthorization(payload, roles).catch(() => null);
  return authorization === null
    ? null
    : { identity: authorization.identityKey, role: authorization.role };
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== VIEWER_PATH) return null;
  let payload: JWTPayload;
  try {
    payload = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
      true,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiMethodNotAllowed("GET");
  }
  if (hasRequestBody(request) || url.search !== "") {
    return apiError(400, "invalid-request", "Invalid request");
  }
  const viewer = await resolveApiViewer(payload, context.accessEnvironment);
  return apiSuccess(viewer === null ? {} : { viewer });
}
