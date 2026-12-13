import { loadCorrespondents } from "../../features/inbound/correspondents";
import {
  type InboundExtractionLossReadDependencies,
  readInboundExtractionLoss,
} from "../../features/inbound/extraction-loss";
import { INBOUND_EVIDENCE_COVERAGE } from "../../features/inbound/read-model";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";
import { type InboundSignalsRepository, unavailableInboundQuality } from "./inbound-signals";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/inbound/correspondents" },
  { method: "GET", path: "/api/v1/inbound/correspondents/:domain" },
];

const collectionPath = "/api/v1/inbound/correspondents";

interface InboundCorrespondentQualityDependencies {
  readonly inboundSignals?: Pick<
    InboundSignalsRepository,
    "loadAssessability" | "getAssessability" | "loadQuality"
  >;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const contextWithQuality = context as ApiHandlerDependencies &
    InboundCorrespondentQualityDependencies &
    InboundExtractionLossReadDependencies;
  const url = new URL(request.url);
  if (url.pathname !== collectionPath && !url.pathname.startsWith(`${collectionPath}/`))
    return null;
  let identity: Record<string, unknown>;
  try {
    identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  void identity;
  if (request.method !== "GET") return methodNotAllowed();
  if (hasRequestBody(request) || [...url.searchParams].length !== 0) return invalidRequest();
  if (context.sourceSurfaces === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const domain = url.pathname === collectionPath ? null : correspondentDomain(url.pathname);
  if (url.pathname !== collectionPath && domain === null) return invalidRequest();
  try {
    const correspondents = await loadCorrespondents(
      context.sourceSurfaces,
      context.tenantId,
      domain,
    );
    const quality = await loadInboundQuality(contextWithQuality, context.tenantId);
    const extractionLoss = await readInboundExtractionLoss(contextWithQuality, context.tenantId);
    if (url.pathname === collectionPath) {
      return apiSuccess({
        correspondents,
        quality,
        coverage: INBOUND_EVIDENCE_COVERAGE,
        extractionLoss,
      });
    }
    const correspondent = correspondents.find((item) => item.domain === domain);
    return correspondent === undefined
      ? apiError(404, "resource-not-found", "Correspondent not found")
      : apiSuccess({ correspondent, quality, coverage: INBOUND_EVIDENCE_COVERAGE, extractionLoss });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function loadInboundQuality(
  context: InboundCorrespondentQualityDependencies,
  tenantId: string,
) {
  const repository = context.inboundSignals;
  const load = repository?.loadAssessability ?? repository?.getAssessability;
  if (repository?.loadQuality === undefined && load === undefined)
    return unavailableInboundQuality();
  try {
    if (repository?.loadQuality !== undefined) return await repository.loadQuality(tenantId);
    // The compatibility singleton has no trusted per-channel identity or observation counts.
    await load?.(tenantId);
    return unavailableInboundQuality();
  } catch {
    return unavailableInboundQuality();
  }
}

function correspondentDomain(pathname: string): string | null {
  const encoded = pathname.slice(collectionPath.length + 1);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    const domain = decodeURIComponent(encoded).trim().toLowerCase();
    return isDomain(domain) ? domain : null;
  } catch {
    return null;
  }
}

function isDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  );
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
}
