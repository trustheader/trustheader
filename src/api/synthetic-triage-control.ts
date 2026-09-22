import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import type { SyntheticTriageControlStore } from "../storage/synthetic-triage-control";
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";

export const SYNTHETIC_TRIAGE_CONTROL_PATH = "/api/v1/reports/synthetic-control/resolve" as const;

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
    return invalidRequest();
  }
  const input = await readInput(request);
  if (input === null) return invalidRequest();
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

async function readInput(request: Request): Promise<{ readonly objectKey: string } | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (!isRecord(value) || Object.keys(value).length !== 1) return null;
  const objectKey = value.objectKey;
  if (typeof objectKey !== "string" || !archiveKeyPattern.test(objectKey)) return null;
  return { objectKey };
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request is invalid");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
