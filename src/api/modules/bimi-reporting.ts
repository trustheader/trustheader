import type { BimiReportingEvidence, BimiReportingRepository } from "../../features/bimi-reporting";
import { normalizeDomain } from "../../features/hosted-bimi";
import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";

export const routes = [
  {
    method: "GET",
    path: "/api/v1/domains/:domain/bimi-reporting",
    access: "authenticated",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export interface BimiReportingApiDependencies {
  readonly bimiReporting?: BimiReportingRepository;
}

const pathPattern = /^\/api\/v1\/domains\/([^/]+)\/bimi-reporting$/u;

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & BimiReportingApiDependencies,
): Promise<Response | null> {
  const parsed = parsePath(new URL(request.url).pathname);
  if (parsed === null) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  const domain = normalizeDomain(parsed.domain);
  if (
    domain === null ||
    hasRequestBody(request) ||
    [...new URL(request.url).searchParams.keys()].length > 0
  ) {
    return apiInvalidRequest();
  }

  const repository = context.bimiReporting;
  if (repository === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const lookup = await repository.load(context.tenantId, domain);
    if (!lookup.domainExists) return apiError(404, "resource-not-found", "Resource not found");
    return apiSuccess(bimiReportingResponse(domain, lookup.evidence));
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function parsePath(pathname: string): { readonly domain: string } | null {
  const match = pathPattern.exec(pathname);
  if (match === null) return null;
  try {
    const domain = decodeURIComponent(match[1] ?? "");
    return domain === "" ? null : { domain };
  } catch {
    return { domain: "" };
  }
}

function bimiReportingResponse(domain: string, evidence: BimiReportingEvidence | null) {
  return {
    policyDomain: domain,
    state: evidence === null ? "absent" : evidence.projection.status,
    namespace: evidence?.namespace ?? null,
    reportId: evidence?.reportId ?? null,
    observedAt: evidence?.observedAt ?? null,
    issues: evidence?.projection.issues ?? [],
    projection: evidence?.projection ?? null,
  } as const;
}
