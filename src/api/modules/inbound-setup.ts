import {
  InboundChannelConflictError,
  InboundChannelNotFoundError,
  type InboundChannel,
  type InboundChannelEnableOptions,
  type InboundChannelStore,
  type InboundProviderPath,
  type InboundReceivingRoute,
  inboundAddressFor,
  inboundReceivingRouteInput,
  isInboundChannelId,
} from "../../features/inbound/channel";
import {
  type InboundExtractionLossReadDependencies,
  readInboundExtractionLoss,
} from "../../features/inbound/extraction-loss";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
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
  let identity;
  try {
    identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (url.search !== "") return invalidRequest();
  const store = context.inboundChannel;
  const reportingDomain = context.reportingDomain?.trim();
  if (store === undefined || reportingDomain === undefined || reportingDomain === "") {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const authorization = accessAuthorizationFromPayload(identity);
  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return invalidRequest();
      const redactAddress = authorization?.role !== "admin" && authorization?.role !== "operator";
      return apiSuccess({
        ...(await readSetupResponse(store, context.tenantId, reportingDomain, { redactAddress })),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method === "POST") {
      const input = await channelEnableFromRequest(request);
      if (input === null) return invalidRequest();
      await store.enable(context.tenantId, input.providerPath, input.options);
      return apiSuccess({
        ...(await readSetupResponse(store, context.tenantId, reportingDomain)),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method !== "PATCH") return methodNotAllowed();
    const input = await receivingRouteFromRequest(request);
    if (input === null) return invalidRequest();
    const channelId = await resolvedRouteChannelId(store, context.tenantId, input.channelId);
    if (channelId === null) return ambiguousChannelSelection();
    return apiSuccess({
      receivingRoute: await store.saveReceivingRoute(context.tenantId, channelId, input.route),
    });
  } catch (error) {
    if (error instanceof InboundChannelConflictError) return ambiguousChannelSelection();
    if (error instanceof InboundChannelNotFoundError) return invalidRequest();
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function readSetupResponse(
  store: InboundChannelStore,
  tenantId: string,
  reportingDomain: string,
  options: { readonly redactAddress?: boolean } = {},
) {
  const [channels, receivingRoutes] = await Promise.all([
    store.list(tenantId),
    store.listReceivingRoutes(tenantId),
  ]);
  return setupResponse(channels, receivingRoutes, reportingDomain, options);
}

async function resolvedRouteChannelId(
  store: InboundChannelStore,
  tenantId: string,
  requestedChannelId: string | undefined,
): Promise<string | null> {
  if (requestedChannelId !== undefined) return requestedChannelId;
  const enabled = (await store.list(tenantId)).filter(
    (channel) => channel.optInState === "enabled",
  );
  return enabled.length === 1 ? (enabled[0]?.channelId ?? null) : null;
}

async function receivingRouteFromRequest(request: Request): Promise<{
  readonly channelId?: string;
  readonly route: NonNullable<ReturnType<typeof inboundReceivingRouteInput>>;
} | null> {
  const body = await jsonRequest(request);
  if (body === null) return null;
  const keys = Object.keys(body).sort();
  if (
    (keys.length !== 3 && keys.length !== 4) ||
    !keys.every((key) =>
      ["approvedGatewayDomains", "channelId", "expectedMailboxDomains", "receivingDomain"].includes(
        key,
      ),
    )
  ) {
    return null;
  }
  if (body.channelId !== undefined && !isInboundChannelId(body.channelId)) return null;
  const route = inboundReceivingRouteInput(body);
  return route === null
    ? null
    : { ...(body.channelId === undefined ? {} : { channelId: body.channelId }), route };
}

async function channelEnableFromRequest(request: Request): Promise<{
  readonly providerPath: InboundProviderPath;
  readonly options: InboundChannelEnableOptions;
} | null> {
  const body = await jsonRequest(request);
  if (body === null || !("providerPath" in body)) return null;
  const keys = Object.keys(body).sort();
  if (
    keys.length < 1 ||
    keys.length > 3 ||
    !keys.every((key) => ["providerPath", "createAdditional", "channelId"].includes(key)) ||
    (body.providerPath !== "microsoft-365" && body.providerPath !== "google-workspace") ||
    (body.createAdditional !== undefined && body.createAdditional !== true) ||
    (body.channelId !== undefined && !isInboundChannelId(body.channelId)) ||
    (body.createAdditional === true && body.channelId !== undefined)
  ) {
    return null;
  }
  return {
    providerPath: body.providerPath,
    options: {
      ...(body.createAdditional === true ? { createAdditional: true } : {}),
      ...(body.channelId === undefined ? {} : { channelId: body.channelId }),
    },
  };
}

async function jsonRequest(request: Request): Promise<Record<string, unknown> | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  try {
    const body: unknown = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function setupResponse(
  channels: readonly InboundChannel[],
  receivingRoutes: readonly InboundReceivingRoute[],
  reportingDomain: string,
  options: { readonly redactAddress?: boolean } = {},
) {
  const redactAddress = options.redactAddress === true;
  const channelResponse = channels.map((channel) =>
    channelForResponse(channel, reportingDomain, redactAddress),
  );
  const routeResponse = receivingRoutes.map(routeForResponse);
  return Object.freeze({
    enabled: channels.some((channel) => channel.optInState === "enabled"),
    privacy: "metadata-only-bodies-discarded-before-any-write",
    channels: Object.freeze(channelResponse),
    receivingRoutes: Object.freeze(routeResponse),
  });
}

function channelForResponse(
  channel: InboundChannel,
  reportingDomain: string,
  redactAddress: boolean,
) {
  return Object.freeze({
    channelId: channel.channelId,
    address: redactAddress
      ? `inbound-[redacted]@${reportingDomain.trim().toLowerCase()}`
      : inboundAddressFor(channel.addressToken, reportingDomain),
    providerPath: channel.providerPath,
    receiptVerification: Object.freeze({
      state: channel.receiptVerificationState,
      enabledAt: channel.enabledAt,
      receiptObservedAt: channel.receiptObservedAt,
    }),
  });
}

function routeForResponse(route: InboundReceivingRoute) {
  return Object.freeze({
    channelId: route.channelId,
    receivingDomain: route.receivingDomain,
    expectedMailboxDomains: route.expectedMailboxDomains,
    approvedGatewayDomains: route.approvedGatewayDomains,
    updatedAt: route.updatedAt,
  });
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function ambiguousChannelSelection(): Response {
  return apiError(409, "invalid-request", "Select an inbound channel");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET, POST, PATCH" });
}
