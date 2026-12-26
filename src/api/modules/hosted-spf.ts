import { type HostedSpfGraphNode, HostedSpfValidationError } from "../../features/hosted-spf";
import {
  HostedSpfPublicationError,
  type HostedSpfService,
} from "../../features/hosted-spf/service";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { hasJsonContentType, readRequestJsonObject } from "../request-body";

const BODY_LIMIT_BYTES = 64 * 1024;
const PATH_PATTERN = /^\/api\/v1\/domains\/([^/]+)\/hosted-spf$/u;

export interface HostedSpfApiDependencies {
  readonly hostedSpf?: HostedSpfService;
}

export const routes = [
  {
    method: "GET",
    path: "/api/v1/domains/:domain/hosted-spf",
    access: "authenticated",
    handler: handle,
  },
  {
    method: "PUT",
    path: "/api/v1/domains/:domain/hosted-spf",
    access: "operator",
    handler: handle,
  },
  {
    method: "DELETE",
    path: "/api/v1/domains/:domain/hosted-spf",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

export async function handle(
  request: Request,
  context: ApiHandlerDependencies & HostedSpfApiDependencies,
): Promise<Response | null> {
  const domain = parsePath(new URL(request.url).pathname);
  if (domain === null) return null;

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
  const actor = identityKeyFromAccessPayload(identity);
  if (actor === null) return apiError(403, "access-denied", "Access denied");

  if ([...new URL(request.url).searchParams.keys()].length > 0) return apiInvalidRequest();
  const service = context.hostedSpf;
  if (service === undefined)
    return apiError(503, "configuration-error", "Hosted SPF publication is unavailable");

  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return apiInvalidRequest();
      const view = await service.load(context.tenantId, domain);
      return apiSuccess(view === null ? { state: "absent", policyDomain: domain } : view);
    }
    if (request.method === "DELETE") {
      if (hasRequestBody(request)) return apiInvalidRequest();
      return apiSuccess(await service.stageExit(context.tenantId, domain, actor));
    }
    if (request.method !== "PUT") return apiMethodNotAllowed("GET, PUT, DELETE");
    const body = hasJsonContentType(request)
      ? await readRequestJsonObject(request, BODY_LIMIT_BYTES)
      : null;
    const input = parsePublishBody(body);
    if (input === null) return apiInvalidRequest();
    if (input.kind === "preview") {
      return apiSuccess({
        preview: await service.preview({
          tenantId: context.tenantId,
          policyDomain: domain,
          automatic: true,
        }),
      });
    }
    return apiSuccess(
      await service.publish({
        tenantId: context.tenantId,
        policyDomain: domain,
        ...(input.automatic
          ? {
              operationId: input.operationId,
              automatic: true,
              ...(input.expectedProposalDigest === undefined
                ? {}
                : { expectedProposalDigest: input.expectedProposalDigest }),
            }
          : {
              operationId: input.operationId,
              sourceCidrs: input.sourceCidrs,
              parentSpfRecords: input.parentSpfRecords,
              graphNodes: input.graphNodes,
            }),
        actor,
      }),
    );
  } catch (error) {
    if (error instanceof HostedSpfValidationError) return apiInvalidRequest();
    if (error instanceof HostedSpfPublicationError) {
      const status = ["unavailable", "read-back-unavailable"].includes(error.code) ? 503 : 409;
      return apiError(
        status,
        status === 503 ? "internal-error" : "invalid-request",
        status === 503
          ? "Hosted SPF publication is unavailable"
          : error.code === "preview-stale"
            ? "Hosted SPF preview is out of date"
            : "Hosted SPF publication conflicted",
      );
    }
    return apiError(500, "internal-error", "Internal server error");
  }
}

function parsePath(pathname: string): string | null {
  const match = PATH_PATTERN.exec(pathname);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return "";
  }
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

function parsePublishBody(body: Record<string, unknown> | null):
  | {
      readonly kind: "publish";
      readonly automatic: false;
      readonly operationId: string;
      readonly sourceCidrs: readonly string[];
      readonly parentSpfRecords: readonly string[];
      readonly graphNodes: readonly HostedSpfGraphNode[];
    }
  | {
      readonly kind: "publish";
      readonly automatic: true;
      readonly operationId: string;
      readonly expectedProposalDigest?: string;
    }
  | { readonly kind: "preview"; readonly automatic: true }
  | null {
  if (body?.automatic === true && body.preview === true && Object.keys(body).length === 2) {
    return { kind: "preview", automatic: true };
  }
  if (body?.automatic === true && typeof body.operationId === "string") {
    const keys = Object.keys(body);
    if (keys.length === 2) {
      return { kind: "publish", operationId: body.operationId, automatic: true };
    }
    if (
      keys.length === 3 &&
      typeof body.expectedProposalDigest === "string" &&
      DIGEST_PATTERN.test(body.expectedProposalDigest)
    ) {
      return {
        kind: "publish",
        operationId: body.operationId,
        automatic: true,
        expectedProposalDigest: body.expectedProposalDigest,
      };
    }
    return null;
  }
  if (
    body === null ||
    body.automatic !== undefined ||
    body.preview !== undefined ||
    typeof body.operationId !== "string" ||
    !stringArray(body.sourceCidrs) ||
    !stringArray(body.parentSpfRecords) ||
    !Array.isArray(body.graphNodes)
  ) {
    return null;
  }
  const graphNodes: HostedSpfGraphNode[] = [];
  for (const candidate of body.graphNodes) {
    if (
      !record(candidate) ||
      typeof candidate.domain !== "string" ||
      !stringArray(candidate.records)
    ) {
      return null;
    }
    if (candidate.voidLookups !== undefined && typeof candidate.voidLookups !== "number") {
      return null;
    }
    if (candidate.addressCounts !== undefined) {
      if (!record(candidate.addressCounts)) return null;
      if (
        Object.entries(candidate.addressCounts).some(
          ([key, value]) => !["a", "mx", "ptr"].includes(key) || typeof value !== "number",
        )
      ) {
        return null;
      }
    }
    graphNodes.push({
      domain: candidate.domain,
      records: candidate.records,
      ...(candidate.voidLookups === undefined ? {} : { voidLookups: candidate.voidLookups }),
      ...(candidate.addressCounts === undefined ? {} : { addressCounts: candidate.addressCounts }),
    });
  }
  return {
    kind: "publish",
    automatic: false,
    operationId: body.operationId,
    sourceCidrs: body.sourceCidrs,
    parentSpfRecords: body.parentSpfRecords,
    graphNodes,
  };
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
