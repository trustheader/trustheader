import {
  normalizeCustomHeaders,
  type WebhookCustomHeader,
} from "../../alerting/channels/webhook-delivery";
import type { ChannelDeliveryLogStore } from "../../alerting/channels/delivery-log";
import { authenticateAccessRequest } from "../../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

const CHANNEL_DELIVERIES_PATH = "/api/v1/channel-deliveries";
const HEADERS_SUFFIX = "/headers";
const DEFAULT_LIMIT = 50;

export interface ChannelDeliveryHandlerDependencies {
  readonly channelDeliveries?: ChannelDeliveryLogStore;
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/channel-deliveries" },
  { method: "PUT", path: "/api/v1/channel-deliveries/:channelId/headers" },
];

export async function handle(
  request: Request,
  baseContext: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    url.pathname !== CHANNEL_DELIVERIES_PATH &&
    !(
      url.pathname.startsWith(`${CHANNEL_DELIVERIES_PATH}/`) &&
      url.pathname.endsWith(HEADERS_SUFFIX)
    )
  ) {
    return null;
  }
  const context = baseContext as ApiHandlerDependencies & ChannelDeliveryHandlerDependencies;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  const store = context.channelDeliveries;
  if (store === undefined || context.tenantId.trim() === "") {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  if (url.pathname === CHANNEL_DELIVERIES_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (hasRequestBody(request)) return invalidRequest();
    const limit = limitQuery(url);
    if (limit === null) return invalidRequest();
    try {
      return apiSuccess(await store.list(context.tenantId, limit));
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }

  if (request.method !== "PUT") return methodNotAllowed("PUT");
  if (url.search !== "") return invalidRequest();
  const channelId = channelIdFromHeadersPath(url.pathname);
  const headers = await parseHeaders(request);
  if (channelId === null || headers === null) return invalidRequest();
  try {
    const updated = await store.replaceHeaders(context.tenantId, channelId, headers);
    return updated === null
      ? apiError(404, "resource-not-found", "Webhook delivery channel not found")
      : apiSuccess({ channelId, headers: updated });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function limitQuery(url: URL): number | null {
  if ([...url.searchParams.keys()].some((key) => key !== "limit")) return null;
  const values = url.searchParams.getAll("limit");
  if (values.length > 1) return null;
  if (values.length === 0) return DEFAULT_LIMIT;
  const value = values[0] ?? "";
  if (!/^[1-9][0-9]{0,2}$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed <= 100 ? parsed : null;
}

function channelIdFromHeadersPath(pathname: string): string | null {
  const prefix = `${CHANNEL_DELIVERIES_PATH}/`;
  const encoded = pathname.slice(prefix.length, -HEADERS_SUFFIX.length);
  if (encoded === "" || encoded.includes("/")) return null;
  try {
    const channelId = decodeURIComponent(encoded);
    return channelId.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(channelId)
      ? channelId
      : null;
  } catch {
    return null;
  }
}

async function parseHeaders(request: Request): Promise<readonly WebhookCustomHeader[] | null> {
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
    if (Object.keys(record).length !== 1 || !Array.isArray(record.headers)) return null;
    return normalizeCustomHeaders(
      record.headers.map((item) => {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw new Error("invalid header");
        }
        const header = item as Record<string, unknown>;
        if (
          Object.keys(header).length !== 2 ||
          typeof header.name !== "string" ||
          typeof header.value !== "string"
        ) {
          throw new Error("invalid header");
        }
        return { name: header.name, value: header.value };
      }),
    );
  } catch {
    return null;
  }
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow });
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}
