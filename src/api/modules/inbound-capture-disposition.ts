import type { InboundCaptureDispositionStore } from "../../features/inbound/capture-disposition";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const INBOUND_CAPTURE_DISPOSITION_PATH = "/api/v1/inbound/capture-disposition";
export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/inbound/capture-disposition" },
  { method: "POST", path: "/api/v1/inbound/capture-disposition" },
];

interface InboundCaptureDispositionHandlerDependencies extends ApiHandlerDependencies {
  readonly captureDisposition?: InboundCaptureDispositionStore;
  readonly now?: () => Date;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== INBOUND_CAPTURE_DISPOSITION_PATH) return null;

  let authorization;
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
  if (
    authorization === null ||
    (authorization.role !== "admin" && authorization.role !== "operator")
  ) {
    return apiError(403, "access-denied", "Access denied");
  }
  if (url.search !== "" || hasRequestBody(request)) return invalidRequest();

  const dependencies = context as InboundCaptureDispositionHandlerDependencies;
  const captureDisposition = dependencies.captureDisposition;
  if (captureDisposition === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const now = dependencies.now?.() ?? new Date();
  if (Number.isNaN(now.getTime())) return apiError(500, "internal-error", "Internal server error");

  try {
    if (request.method === "GET") {
      return apiSuccess({ disposition: await captureDisposition.get(context.tenantId, now) });
    }
    if (request.method !== "POST") return methodNotAllowed();
    const result = await captureDisposition.dispose({ tenantId: context.tenantId, now });
    if (result.state === "disposed") return apiSuccess({ disposition: result.disposition });
    if (result.state === "missing") {
      return apiError(404, "resource-not-found", "No expired capture window");
    }
    return apiError(
      409,
      "invalid-request",
      result.state === "active"
        ? "Capture window is still active"
        : "Capture cohort exceeds the disposal cap",
    );
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET, POST" });
}
