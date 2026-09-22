import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from "../security/access";
import { identityKeyFromAccessPayload } from "../security/roles";
import {
  RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH,
  type ReceiptAuthenticityRefreshInput,
  type ReceiptAuthenticityRefreshResult,
} from "../storage/receipt-authenticity-refresh";
import { authorize } from "./authorization";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";

export const RECEIPT_AUTHENTICITY_REFRESH_PATH_PATTERN =
  /^\/api\/v1\/receipts\/([^/]+)\/authenticity-refresh$/u;
export type ReceiptAuthenticityRefreshOperation = (
  input: Pick<ReceiptAuthenticityRefreshInput, "tenantId" | "receiptId" | "actor" | "assessedAt">,
) => Promise<ReceiptAuthenticityRefreshResult>;

export async function handleReceiptAuthenticityRefresh(
  request: Request,
  dependencies: {
    readonly accessEnvironment: AccessEnvironment;
    readonly accessVerification: AccessVerificationOptions;
    readonly tenantId: string;
    readonly refresh?: ReceiptAuthenticityRefreshOperation;
  },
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
  if (
    !(
      await authorize(
        identity,
        { method: "POST", path: RECEIPT_AUTHENTICITY_REFRESH_ROUTE_PATH },
        request,
      )
    ).allowed
  )
    return apiError(403, "access-denied", "Access denied");
  if (request.method !== "POST")
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
  const url = new URL(request.url);
  const value = RECEIPT_AUTHENTICITY_REFRESH_PATH_PATTERN.exec(url.pathname)?.[1];
  const receiptId = value !== undefined && /^[1-9][0-9]*$/u.test(value) ? Number(value) : NaN;
  const actor = identityKeyFromAccessPayload(identity);
  if (
    !Number.isSafeInteger(receiptId) ||
    actor === null ||
    url.search !== "" ||
    hasRequestBody(request)
  )
    return apiError(400, "invalid-request", "Request is invalid");
  if (dependencies.refresh === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  let result;
  try {
    result = await dependencies.refresh({
      tenantId: dependencies.tenantId,
      receiptId,
      actor,
      assessedAt: new Date().toISOString(),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
  switch (result.status) {
    case "applied":
      return apiSuccess({
        receiptId,
        reportId: result.reportId,
        verification: result.verification,
        changed: result.changed,
      });
    case "not-found":
      return apiError(404, "resource-not-found", "Receipt not found");
    case "retention-expired":
      return apiError(410, "retention-expired", "Receipt raw evidence is no longer retained");
    case "archive-missing":
      return apiError(409, "invalid-request", "The exact receipt archive object is missing");
    case "archive-integrity-failed":
      return apiError(409, "invalid-request", "Receipt archive integrity verification failed");
    case "conflict":
      return apiError(409, "invalid-request", "Receipt evidence changed; retry the refresh");
    case "unsupported":
      return apiError(
        409,
        "invalid-request",
        `Receipt authenticity refresh is unavailable: ${result.reason}`,
      );
  }
}
