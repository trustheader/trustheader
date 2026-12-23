import {
  normalizeCustomHeaders,
  type WebhookCustomHeader,
} from "../../alerting/channels/webhook-delivery";
import type { ChannelDeliveryLogStore } from "../../alerting/channels/delivery-log";
import { authenticateAccessRequest } from "../../security/access";
import {
  type ApiHandlerDependencies,
  apiInvalidRequest,
  apiMethodNotAllowed,
  type ApiRouteDescriptor,
} from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import { hasJsonContentType, readJsonBody } from "../request-body";

const CHANNEL_DELIVERIES_PATH = "/api/v1/channel-deliveries";
const HEADERS_SUFFIX = "/headers";
const DEFAULT_LIMIT = 50;
/** Webhook headers may total 4,096 bytes, which take 25 KB as JSON escapes. */
const HEADERS_BODY_LIMIT_BYTES = 32 * 1024;

export interface ChannelDeliveryHandlerDependencies {
  readonly channelDeliveries?: ChannelDeliveryLogStore;
}

export const routes = [
  { method: "GET", path: "/api/v1/channel-deliveries", access: "authenticated", handler: handle },
  {
    method: "PUT",
    path: "/api/v1/channel-deliveries/:channelId/headers",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];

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
    if (request.method !== "GET") return apiMethodNotAllowed("GET");
    if (hasRequestBody(request)) return apiInvalidRequest("Invalid request");
    const limit = limitQuery(url);
    if (limit === null) return apiInvalidRequest("Invalid request");
    try {
      return apiSuccess(await store.list(context.tenantId, limit));
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }

  if (request.method !== "PUT") return apiMethodNotAllowed("PUT");
  if (url.search !== "") return apiInvalidRequest("Invalid request");
  const channelId = channelIdFromHeadersPath(url.pathname);
  const headers = await parseHeaders(request);
  if (headers instanceof Response) return headers;
  if (channelId === null || headers === null) return apiInvalidRequest("Invalid request");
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

async function parseHeaders(
  request: Request,
): Promise<readonly WebhookCustomHeader[] | Response | null> {
  if (!hasJsonContentType(request)) return null;
  const record = await readJsonBody(request, HEADERS_BODY_LIMIT_BYTES);
  if (record === null || record instanceof Response) return record;
  try {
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
