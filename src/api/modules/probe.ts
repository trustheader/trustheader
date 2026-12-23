import { issueProbeAddress, type ProbeAddressStore } from "../../features/probe";
import { isDnsName, normalizeDomain } from "../../ingest/addressing";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import { readJsonBody } from "../request-body";

/** One action word. */
const BODY_LIMIT_BYTES = 1024;

export const routes = [
  {
    method: "GET",
    path: "/api/v1/domains/:domain/probe",
    access: "authenticated",
    handler: handle,
  },
  { method: "POST", path: "/api/v1/domains/:domain/probe", access: "operator", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export interface ProbeApiDependencies {
  readonly probes?: ProbeAddressStore;
  readonly reportingDomain?: string;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & ProbeApiDependencies,
): Promise<Response | null> {
  const domain = domainFromPath(new URL(request.url).pathname);
  if (domain === null) return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const store = context.probes;
  if (store === undefined || context.reportingDomain === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  if (request.method === "GET") {
    try {
      const address = await store.find(context.tenantId, domain);
      const results = await store.listResults(context.tenantId, domain, 20);
      return apiSuccess({
        address:
          address === null
            ? null
            : {
                issuedAt: address.issuedAt,
                expiresAt: address.expiresAt,
                revokedAt: address.revokedAt,
              },
        results: results.map((result) => ({
          receivedAt: result.receivedAt,
          verdicts: result.verdicts,
          explanations: result.explanations,
        })),
      });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method !== "POST")
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET, POST",
    });
  const body = await readJsonBody(request, BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  if (body === null || typeof body.action !== "string")
    return apiError(400, "invalid-request", "Invalid request");
  if (body.action === "issue") {
    try {
      if (context.domains !== undefined) {
        const monitored = await context.domains.find(context.tenantId, domain);
        if (monitored === null || monitored.tenant_id !== context.tenantId) {
          return apiError(404, "resource-not-found", "Monitored domain not found");
        }
      }
      const issued = await issueProbeAddress({
        store,
        tenantId: context.tenantId,
        domain,
        reportingDomain: context.reportingDomain,
      });
      return apiSuccess(issued, 201);
    } catch (error) {
      if (isForeignKeyError(error)) {
        return apiError(404, "resource-not-found", "Monitored domain not found");
      }
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (body.action === "revoke") {
    try {
      const revoked = await store.revoke(context.tenantId, domain, new Date().toISOString());
      return revoked
        ? apiSuccess({ revoked: true })
        : apiError(404, "resource-not-found", "Probe address not found");
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  return apiError(400, "invalid-request", "Invalid request");
}

function isForeignKeyError(error: unknown): boolean {
  return error instanceof Error && /foreign key/iu.test(error.message);
}

function domainFromPath(pathname: string): string | null {
  const match = /^\/api\/v1\/domains\/([^/]+)\/probe$/u.exec(pathname);
  if (match === null) return null;
  try {
    const domain = normalizeDomain(decodeURIComponent(match[1] ?? ""));
    return isDnsName(domain) && domain.split(".").length >= 2 ? domain : null;
  } catch {
    return null;
  }
}
