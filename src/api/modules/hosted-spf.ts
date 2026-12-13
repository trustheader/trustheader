import { type HostedSpfGraphNode, HostedSpfValidationError } from "../../features/hosted-spf";
import {
  HostedSpfPublicationError,
  type HostedSpfService,
} from "../../features/hosted-spf/service";
import { authenticateAccessRequest } from "../../security/access";
import { identityKeyFromAccessPayload } from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

const BODY_LIMIT_BYTES = 64 * 1024;
const PATH_PATTERN = /^\/api\/v1\/domains\/([^/]+)\/hosted-spf$/u;

export interface HostedSpfApiDependencies {
  readonly hostedSpf?: HostedSpfService;
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/domains/:domain/hosted-spf" },
  { method: "PUT", path: "/api/v1/domains/:domain/hosted-spf" },
  { method: "DELETE", path: "/api/v1/domains/:domain/hosted-spf" },
];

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

  if ([...new URL(request.url).searchParams.keys()].length > 0) return invalidRequest();
  const service = context.hostedSpf;
  if (service === undefined)
    return apiError(503, "configuration-error", "Hosted SPF publication is unavailable");

  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return invalidRequest();
      const view = await service.load(context.tenantId, domain);
      return apiSuccess(view === null ? { state: "absent", policyDomain: domain } : view);
    }
    if (request.method === "DELETE") {
      if (hasRequestBody(request)) return invalidRequest();
      return apiSuccess(await service.stageExit(context.tenantId, domain, actor));
    }
    if (request.method !== "PUT") return methodNotAllowed();
    const body = await readJsonObject(request, BODY_LIMIT_BYTES);
    const input = parsePublishBody(body);
    if (input === null) return invalidRequest();
    return apiSuccess(
      await service.publish({
        tenantId: context.tenantId,
        policyDomain: domain,
        ...input,
        actor,
      }),
    );
  } catch (error) {
    if (error instanceof HostedSpfValidationError) return invalidRequest();
    if (error instanceof HostedSpfPublicationError) {
      const status = ["unavailable", "read-back-unavailable"].includes(error.code) ? 503 : 409;
      return apiError(
        status,
        status === 503 ? "internal-error" : "invalid-request",
        status === 503
          ? "Hosted SPF publication is unavailable"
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

function parsePublishBody(body: Record<string, unknown> | null):
  | {
      readonly operationId: string;
      readonly sourceCidrs: readonly string[];
      readonly parentSpfRecords: readonly string[];
      readonly graphNodes: readonly HostedSpfGraphNode[];
    }
  | { operationId: string; automatic: true }
  | null {
  if (
    body?.automatic === true &&
    typeof body.operationId === "string" &&
    Object.keys(body).length === 2
  )
    return { operationId: body.operationId, automatic: true };
  if (
    body === null ||
    body.automatic !== undefined ||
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
    operationId: body.operationId,
    sourceCidrs: body.sourceCidrs,
    parentSpfRecords: body.parentSpfRecords,
    graphNodes,
  };
}

async function readJsonObject(
  request: Request,
  maximumBytes: number,
): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes)) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximumBytes) return null;
      parts.push(part.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return record(value) ? value : null;
  } catch {
    return null;
  } finally {
    await reader.cancel();
  }
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", {
    allow: "GET, PUT, DELETE",
  });
}
