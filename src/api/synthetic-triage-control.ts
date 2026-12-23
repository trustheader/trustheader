import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import type { SyntheticTriageControlStore } from "../storage/synthetic-triage-control";
import { apiInvalidRequest } from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";
import { readJsonBody } from "./request-body";

export const SYNTHETIC_TRIAGE_CONTROL_PATH = "/api/v1/reports/synthetic-control/resolve" as const;

/** One archive key, which the pattern below holds to about 70 characters. */
const BODY_LIMIT_BYTES = 1024;
const archiveKeyPattern =
  /^raw\/(dmarc-aggregate|dmarc-failure|tlsrpt|unknown)\/\d{4}-\d{2}-\d{2}\/[0-9A-HJKMNP-TV-Z]{26}\.(gz|zip|xml|json|eml)$/u;

export interface SyntheticTriageControlHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly triageControls?: SyntheticTriageControlStore;
  readonly now?: () => Date;
}

export async function handleSyntheticTriageControlRequest(
  request: Request,
  dependencies: SyntheticTriageControlHandlerDependencies,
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
  if (request.method !== "POST") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
  }
  if (new URL(request.url).pathname !== SYNTHETIC_TRIAGE_CONTROL_PATH) {
    return apiError(404, "route-not-found", "API route not found");
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return apiInvalidRequest("Request is invalid");
  }
  const input = await readInput(request);
  if (input instanceof Response) return input;
  if (input === null) return apiInvalidRequest("Request is invalid");
  const tenantId = dependencies.tenantId.trim();
  if (tenantId === "" || dependencies.triageControls === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  let result;
  try {
    result = await dependencies.triageControls.resolve({
      tenantId,
      r2Key: input.objectKey,
      resolvedAt: (dependencies.now?.() ?? new Date()).toISOString(),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
  if (result.status === "cardinality-mismatch") {
    return apiError(404, "resource-not-found", "Synthetic control not found");
  }
  return apiSuccess({
    resolution: {
      status: result.status,
      objectKey: input.objectKey,
      reason: result.reason,
      rows: result.rows,
    },
  });
}

async function readInput(
  request: Request,
): Promise<{ readonly objectKey: string } | Response | null> {
  const value = await readJsonBody(request, BODY_LIMIT_BYTES);
  if (value === null || value instanceof Response) return value;
  if (Object.keys(value).length !== 1) return null;
  const objectKey = value.objectKey;
  if (typeof objectKey !== "string" || !archiveKeyPattern.test(objectKey)) return null;
  return { objectKey };
}
