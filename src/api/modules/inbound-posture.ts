import {
  type InboundExtractionLossReadDependencies,
  readInboundExtractionLoss,
} from "../../features/inbound/extraction-loss";
import type { CorrespondentPostureRepository } from "../../features/inbound/posture";
import { INBOUND_EVIDENCE_COVERAGE } from "../../features/inbound/read-model";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const INBOUND_POSTURE_PATH = "/api/v1/inbound/posture";

export const routes = [
  { method: "GET", path: "/api/v1/inbound/posture", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export interface InboundPostureApiDependencies extends InboundExtractionLossReadDependencies {
  readonly accessEnvironment: Parameters<typeof authenticateAccessRequest>[1];
  readonly accessVerification: Parameters<typeof authenticateAccessRequest>[2];
  readonly tenantId: string;
  readonly inboundPosture?: Pick<CorrespondentPostureRepository, "list">;
}

export async function handle(
  request: Request,
  dependencies: InboundPostureApiDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== INBOUND_POSTURE_PATH) return null;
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
  if (hasRequestBody(request) || [...url.searchParams.keys()].length > 0) {
    return apiError(400, "invalid-request", "Invalid request");
  }
  if (dependencies.inboundPosture === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    return apiSuccess({
      postures: await dependencies.inboundPosture.list(dependencies.tenantId),
      coverage: INBOUND_EVIDENCE_COVERAGE,
      extractionLoss: await readInboundExtractionLoss(dependencies, dependencies.tenantId),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}
