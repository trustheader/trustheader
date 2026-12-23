import {
  buildComplianceEvidencePack,
  type ComplianceEvidenceSnapshot,
} from "../../features/compliance/evidence";
import type { ComplianceEvidenceRepository } from "../../features/compliance/repository";
import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

const COMPLIANCE_EVIDENCE_PATH = "/api/v1/compliance-evidence";
const exactTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export interface ComplianceEvidenceDependencies extends ApiHandlerDependencies {
  readonly complianceEvidence?: ComplianceEvidenceRepository;
}

export const routes = [
  { method: "GET", path: "/api/v1/compliance-evidence", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ComplianceEvidenceDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== COMPLIANCE_EVIDENCE_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  if (hasRequestBody(request) || [...url.searchParams.keys()].some((key) => key !== "at")) {
    return apiInvalidRequest("Invalid request");
  }
  const requestedPoints = url.searchParams.getAll("at");
  if (requestedPoints.length > 1) return apiInvalidRequest("Invalid request");
  const chosenAt = evidencePoint(requestedPoints[0]);
  if (chosenAt === null) return apiInvalidRequest("Invalid request");
  if (context.complianceEvidence === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const snapshot: ComplianceEvidenceSnapshot = await context.complianceEvidence.load(
      context.tenantId,
      chosenAt,
    );
    return apiSuccess(buildComplianceEvidencePack(snapshot, chosenAt));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function evidencePoint(value: string | undefined): Date | null {
  if (value === undefined) return new Date();
  if (!exactTimestampPattern.test(value)) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== value || parsed > new Date()
    ? null
    : parsed;
}
