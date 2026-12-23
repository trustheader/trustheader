import {
  type HostedBimiObjectBucket,
  type HostedBimiRepository,
  hostedBimiDnsRecord,
  normalizeDomain,
  storeHostedBimiAsset,
} from "../../features/hosted-bimi";
import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";

export interface HostedBimiApiDependencies {
  readonly hostedBimiRepository?: HostedBimiRepository;
  readonly hostedBimiAssets?: HostedBimiObjectBucket & { delete?(key: string): Promise<void> };
  /** HTTPS origin of the separately deployed public Worker, never the dashboard origin. */
  readonly hostedBimiPublicBaseUrl?: string;
}

export const routes = [
  {
    method: "GET",
    path: "/api/v1/domains/:domain/hosted-bimi",
    access: "authenticated",
    handler: handle,
  },
  {
    method: "PUT",
    path: "/api/v1/domains/:domain/hosted-bimi/logo",
    access: "operator",
    handler: handle,
  },
  {
    method: "PUT",
    path: "/api/v1/domains/:domain/hosted-bimi/certificate",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & HostedBimiApiDependencies,
): Promise<Response | null> {
  const parsed = parsePath(new URL(request.url).pathname);
  if (parsed === null) return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const domain = normalizeDomain(parsed.domain);
  if (domain === null) return apiError(404, "resource-not-found", "Resource not found");
  const repository = context.hostedBimiRepository;
  if (repository === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  const current = await repository.find(context.tenantId, domain);
  if (current === null) return apiError(404, "resource-not-found", "Resource not found");
  if (parsed.kind === null) {
    if (request.method !== "GET") return apiMethodNotAllowed("GET");
    let record: string | null = null;
    try {
      record =
        current.logoKey === null ||
        current.certificateKey === null ||
        context.hostedBimiPublicBaseUrl === undefined
          ? null
          : hostedBimiDnsRecord(context.hostedBimiPublicBaseUrl, domain);
    } catch {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    return apiSuccess({
      domain,
      logoUploaded: current.logoKey !== null,
      certificateUploaded: current.certificateKey !== null,
      ready: current.logoKey !== null && current.certificateKey !== null && record !== null,
      record,
      publishing: "The generated record is displayed only; this service does not publish DNS.",
    });
  }
  if (request.method !== "PUT") return apiMethodNotAllowed("PUT");
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    expectedContentType(parsed.kind)
  ) {
    return apiError(400, "invalid-request", "Invalid request");
  }
  const assets = context.hostedBimiAssets;
  if (assets === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  try {
    const result = await storeHostedBimiAsset({
      tenantId: context.tenantId,
      domain,
      kind: parsed.kind,
      request,
      assets,
      repository,
    });
    return result.ok
      ? apiSuccess({ uploaded: parsed.kind })
      : apiError(400, "invalid-request", result.reason);
  } catch {
    return apiError(503, "internal-error", "Hosted asset storage is unavailable");
  }
}

function parsePath(
  pathname: string,
): { readonly domain: string; readonly kind: "logo" | "certificate" | null } | null {
  const match = /^\/api\/v1\/domains\/([^/]+)\/hosted-bimi(?:\/(logo|certificate))?$/u.exec(
    pathname,
  );
  if (match === null) return null;
  let domain: string;
  try {
    domain = decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
  return { domain, kind: match[2] === undefined ? null : (match[2] as "logo" | "certificate") };
}

function expectedContentType(kind: "logo" | "certificate"): string {
  return kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain";
}
