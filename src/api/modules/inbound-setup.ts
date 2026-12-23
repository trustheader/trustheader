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
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { hasJsonContentType, readJsonBody } from "../request-body";

export const routes = [
  { method: "GET", path: "/api/v1/inbound/setup", access: "with-role", handler: handle },
  { method: "POST", path: "/api/v1/inbound/setup", access: "operator", handler: handle },
  { method: "PATCH", path: "/api/v1/inbound/setup", access: "operator", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

const setupPath = "/api/v1/inbound/setup";
/** A receiving route names up to 33 domains, which take 51 KB as JSON escapes. */
const BODY_LIMIT_BYTES = 64 * 1024;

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
      true,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (url.search !== "") return apiInvalidRequest("Invalid request");
  const store = context.inboundChannel;
  const reportingDomain = context.reportingDomain?.trim();
  if (store === undefined || reportingDomain === undefined || reportingDomain === "") {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const authorization = accessAuthorizationFromPayload(identity);
  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
      const redactAddress = authorization?.role !== "admin" && authorization?.role !== "operator";
      return apiSuccess({
        ...(await readSetupResponse(store, context.tenantId, reportingDomain, { redactAddress })),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method === "POST") {
      const input = await channelEnableFromRequest(request);
      if (input instanceof Response) return input;
      if (input === null) return apiInvalidRequest("Invalid request");
      await store.enable(context.tenantId, input.providerPath, input.options);
      return apiSuccess({
        ...(await readSetupResponse(store, context.tenantId, reportingDomain)),
        extractionLoss: await readInboundExtractionLoss(context, context.tenantId),
      });
    }
    if (request.method !== "PATCH") return apiMethodNotAllowed("GET, POST, PATCH");
    const input = await receivingRouteFromRequest(request);
    if (input instanceof Response) return input;
    if (input === null) return apiInvalidRequest("Invalid request");
    const channelId = await resolvedRouteChannelId(store, context.tenantId, input.channelId);
    if (channelId === null) return ambiguousChannelSelection();
    return apiSuccess({
      receivingRoute: await store.saveReceivingRoute(context.tenantId, channelId, input.route),
    });
  } catch (error) {
    if (error instanceof InboundChannelConflictError) return ambiguousChannelSelection();
    if (error instanceof InboundChannelNotFoundError) return apiInvalidRequest("Invalid request");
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

async function receivingRouteFromRequest(request: Request): Promise<
  | {
      readonly channelId?: string;
      readonly route: NonNullable<ReturnType<typeof inboundReceivingRouteInput>>;
    }
  | Response
  | null
> {
  const body = await jsonRequest(request);
  if (body === null || body instanceof Response) return body;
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

async function channelEnableFromRequest(request: Request): Promise<
  | {
      readonly providerPath: InboundProviderPath;
      readonly options: InboundChannelEnableOptions;
    }
  | Response
  | null
> {
  const body = await jsonRequest(request);
  if (body === null || body instanceof Response) return body;
  if (!("providerPath" in body)) return null;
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

async function jsonRequest(request: Request): Promise<Record<string, unknown> | Response | null> {
  return hasJsonContentType(request) ? readJsonBody(request, BODY_LIMIT_BYTES) : null;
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

function ambiguousChannelSelection(): Response {
  return apiError(409, "invalid-request", "Select an inbound channel");
}
