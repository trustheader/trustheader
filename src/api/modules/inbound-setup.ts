import {
  type InboundChannel,
  type InboundChannelStore,
  type InboundProviderPath,
  inboundAddressFor,
  inboundReceivingRouteInput,
} from "../../features/inbound/channel";
import {
  type InboundExtractionLossReadDependencies,
  readInboundExtractionLoss,
} from "../../features/inbound/extraction-loss";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/inbound/setup" },
  { method: "POST", path: "/api/v1/inbound/setup" },
  { method: "PATCH", path: "/api/v1/inbound/setup" },
];

const setupPath = "/api/v1/inbound/setup";

export interface InboundSetupHandlerDependencies {
  readonly inboundChannel?: InboundChannelStore;
  readonly reportingDomain?: string;
}

export async function handle(
  request: Request,
  baseContext: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== setupPath) return null;
  const context = baseContext as ApiHandlerDependencies &
    InboundSetupHandlerDependencies &
    InboundExtractionLossReadDependencies;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (url.search !== "") return invalidRequest();
  const store = context.inboundChannel;
  const reportingDomain = context.reportingDomain?.trim();
  if (store === undefined || reportingDomain === undefined || reportingDomain === "") {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return invalidRequest();
      return apiSuccess({
        ...setupResponse(await store.load(context.tenantId), reportingDomain),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method === "POST") {
      const providerPath = await providerPathFromRequest(request);
      if (providerPath === null) return invalidRequest();
      return apiSuccess({
        ...setupResponse(await store.enable(context.tenantId, providerPath), reportingDomain),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method !== "PATCH") return methodNotAllowed();
    const route = await receivingRouteFromRequest(request);
    if (route === null) return invalidRequest();
    return apiSuccess({ receivingRoute: await store.saveReceivingRoute(context.tenantId, route) });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function receivingRouteFromRequest(request: Request) {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  try {
    const body: unknown = await request.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    if (
      keys.length !== 3 ||
      keys.join(",") !== "approvedGatewayDomains,expectedMailboxDomains,receivingDomain"
    ) {
      return null;
    }
    return inboundReceivingRouteInput(record);
  } catch {
    return null;
  }
}

export function setupResponse(channel: InboundChannel | null, reportingDomain: string) {
  if (channel === null) {
    return Object.freeze({
      enabled: false,
      privacy: "metadata-only-bodies-discarded-before-any-write",
      channel: null,
    });
  }
  return Object.freeze({
    enabled: channel.optInState === "enabled",
    privacy: "metadata-only-bodies-discarded-before-any-write",
    channel: Object.freeze({
      address: inboundAddressFor(channel.addressToken, reportingDomain),
      providerPath: channel.providerPath,
      receiptVerification: Object.freeze({
        state: channel.receiptVerificationState,
        enabledAt: channel.enabledAt,
        receiptObservedAt: channel.receiptObservedAt,
      }),
    }),
  });
}

async function providerPathFromRequest(request: Request): Promise<InboundProviderPath | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  try {
    const body: unknown = await request.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    const record = body as Record<string, unknown>;
    if (Object.keys(record).length !== 1 || !("providerPath" in record)) return null;
    return record.providerPath === "microsoft-365" || record.providerPath === "google-workspace"
      ? record.providerPath
      : null;
  } catch {
    return null;
  }
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET, POST, PATCH" });
}
