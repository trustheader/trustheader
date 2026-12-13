import { authenticateAccessRequest } from "../../security/access";
import {
  type AccessAuthorization,
  accessAuthorizationFromPayload,
  configuredAdminIdentityList,
  createD1IdentityRoleRepository,
  type IdentityRoleRepository,
  isAccessRole,
  normalizeIdentityKey,
} from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const ROLES_PATH = "/api/v1/roles";
export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/roles" },
  { method: "PUT", path: "/api/v1/roles/:identityKey" },
  { method: "DELETE", path: "/api/v1/roles/:identityKey" },
];

interface RoleModuleDependencies extends ApiHandlerDependencies {
  readonly roles?: IdentityRoleRepository;
  readonly now?: () => Date;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== ROLES_PATH && !url.pathname.startsWith(`${ROLES_PATH}/`)) return null;

  let authorization: AccessAuthorization | null;
  try {
    const identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
    authorization = accessAuthorizationFromPayload(identity);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (authorization?.role !== "admin") {
    return apiError(403, "access-denied", "Access denied");
  }
  if (url.search !== "") return apiError(400, "invalid-request", "Invalid request");

  const dependencies = context as RoleModuleDependencies;
  const repository =
    dependencies.roles ??
    (context.accessEnvironment.DB === undefined
      ? undefined
      : createD1IdentityRoleRepository(context.accessEnvironment.DB));
  if (repository === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const tenantId = requiredValue(context.tenantId);

  try {
    if (url.pathname === ROLES_PATH) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (hasRequestBody(request)) return apiError(400, "invalid-request", "Invalid request");
      return apiSuccess({
        configuredAdmins: configuredAdminIdentityList(
          context.accessEnvironment.ACCESS_ADMIN_IDENTITIES,
        ),
        assignments: await repository.list(tenantId),
        currentIdentity: authorization,
        authorizationBootstrapOpen: authorization.bootstrapOpen,
      });
    }

    const identityKey = requestedIdentityKey(url.pathname);
    if (identityKey === null) return apiError(404, "route-not-found", "API route not found");
    if (request.method === "PUT") {
      const body = await readRoleBody(request);
      if (body === null) return apiError(400, "invalid-request", "Invalid request");
      const updatedAt = (dependencies.now?.() ?? new Date()).toISOString();
      const preserveStoredAdmin =
        configuredAdminIdentityList(context.accessEnvironment.ACCESS_ADMIN_IDENTITIES).length === 0;
      const changed = await repository.set(
        tenantId,
        identityKey,
        body.role,
        authorization.identityKey,
        updatedAt,
        preserveStoredAdmin,
      );
      if (!changed) {
        return apiError(
          400,
          "invalid-request",
          "Keep at least one stored admin until ACCESS_ADMIN_IDENTITIES is configured",
        );
      }
      return apiSuccess({
        assignment: {
          identityKey,
          role: body.role,
          updatedAt,
          updatedBy: authorization.identityKey,
        },
      });
    }
    if (request.method === "DELETE") {
      if (hasRequestBody(request)) return apiError(400, "invalid-request", "Invalid request");
      const assignment = (await repository.list(tenantId)).find(
        (candidate) => normalizeIdentityKey(candidate.identityKey) === identityKey,
      );
      if (assignment === undefined) {
        return apiError(404, "resource-not-found", "Role assignment not found");
      }
      const removed = await repository.remove(
        tenantId,
        identityKey,
        configuredAdminIdentityList(context.accessEnvironment.ACCESS_ADMIN_IDENTITIES).length === 0,
      );
      if (!removed) {
        return apiError(
          400,
          "invalid-request",
          "Keep at least one stored admin until ACCESS_ADMIN_IDENTITIES is configured",
        );
      }
      return apiSuccess({ removed: true });
    }
    return methodNotAllowed("PUT, DELETE");
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function readRoleBody(
  request: Request,
): Promise<{ readonly role: "admin" | "operator" | "viewer" } | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,4}$/u.test(declared) || Number(declared) > 1_024)) return null;
  if (request.body === null) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 1_024) return null;
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).length !== 1 || !isAccessRole(value.role)) return null;
  return { role: value.role };
}

function requestedIdentityKey(pathname: string): string | null {
  const encoded = pathname.slice(`${ROLES_PATH}/`.length);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    return normalizeIdentityKey(requiredValue(decodeURIComponent(encoded)));
  } catch {
    return null;
  }
}

function requiredValue(value: string): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.length > 320 || containsControlCharacter(normalized)) {
    throw new Error("Value is invalid");
  }
  return normalized;
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
