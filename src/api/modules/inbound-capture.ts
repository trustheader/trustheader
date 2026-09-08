import type { InboundCaptureWindowStore } from "../../features/inbound/capture-window";
import { authenticateAccessRequest } from "../../security/access";
import { accessAuthorizationFromPayload } from "../../security/roles";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const INBOUND_CAPTURE_WINDOW_PATH = "/api/v1/inbound/capture-window";
export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/inbound/capture-window" },
  { method: "POST", path: "/api/v1/inbound/capture-window" },
];

interface InboundCaptureHandlerDependencies extends ApiHandlerDependencies {
  readonly captureWindow?: InboundCaptureWindowStore;
  readonly now?: () => Date;
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== INBOUND_CAPTURE_WINDOW_PATH) return null;

  let authorization;
  try {
    const identity = await authenticateAccessRequest(
      request,
      context.accessEnvironment,
      context.accessVerification,
    );
    authorization = accessAuthorizationFromPayload(identity);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (
    authorization === null ||
    (authorization.role !== "admin" && authorization.role !== "operator")
  ) {
    return apiError(403, "access-denied", "Access denied");
  }
  if (url.search !== "") return invalidRequest();

  const dependencies = context as InboundCaptureHandlerDependencies;
  const captureWindow = dependencies.captureWindow;
  if (captureWindow === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  const now = dependencies.now?.() ?? new Date();
  if (Number.isNaN(now.getTime())) return apiError(500, "internal-error", "Internal server error");

  try {
    if (request.method === "GET") {
      if (hasRequestBody(request)) return invalidRequest();
      return apiSuccess({ window: await captureWindow.active(context.tenantId, now) });
    }
    if (request.method !== "POST") return methodNotAllowed();
    const durationSeconds = await durationFromRequest(request);
    if (durationSeconds === null) return invalidRequest();
    const result = await captureWindow.open({
      tenantId: context.tenantId,
      openedBy: authorization.identityKey,
      durationSeconds,
      now,
    });
    return apiSuccess(result, result.state === "conflict" ? 409 : 200);
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

async function durationFromRequest(request: Request): Promise<number | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return null;
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,4}$/u.test(declared) || Number(declared) > 1_024)) return null;
  if (!hasRequestBody(request) || request.body === null) return null;
  const bytes = await readBoundedBody(request.body, 1_024);
  if (bytes === null) return null;
  try {
    const text = new TextDecoder().decode(bytes);
    if (hasDuplicateTopLevelKeys(text)) return null;
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || Object.keys(value).length !== 1 || !("durationSeconds" in value)) {
      return null;
    }
    const duration = value.durationSeconds;
    return typeof duration === "number" &&
      Number.isSafeInteger(duration) &&
      duration >= 1 &&
      duration <= 3_600
      ? duration
      : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  if (length === 0) return null;
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** JSON.parse accepts duplicate object members; this wire contract does not. */
function hasDuplicateTopLevelKeys(value: string): boolean {
  let position = skipWhitespace(value, 0);
  if (value[position] !== "{") return false;
  position = skipWhitespace(value, position + 1);
  const keys = new Set<string>();
  if (value[position] === "}") return false;
  for (;;) {
    const key = jsonStringAt(value, position);
    if (key === null) return false;
    if (keys.has(key.value)) return true;
    keys.add(key.value);
    position = skipWhitespace(value, key.next);
    if (value[position] !== ":") return false;
    const valueEnd = jsonValueEnd(value, skipWhitespace(value, position + 1));
    if (valueEnd === null) return false;
    position = valueEnd;
    position = skipWhitespace(value, position);
    if (value[position] === "}") return false;
    if (value[position] !== ",") return false;
    position = skipWhitespace(value, position + 1);
  }
}

function jsonValueEnd(value: string, position: number): number | null {
  const first = value[position];
  if (first === '"') return jsonStringAt(value, position)?.next ?? null;
  if (first === "{" || first === "[") {
    const close = first === "{" ? "}" : "]";
    let depth = 1;
    let cursor = position + 1;
    while (depth > 0) {
      const character = value[cursor];
      if (character === undefined) return null;
      if (character === '"') {
        const string = jsonStringAt(value, cursor);
        if (string === null) return null;
        cursor = string.next;
        continue;
      }
      if (character === first) depth += 1;
      else if (character === close) depth -= 1;
      cursor += 1;
    }
    return cursor;
  }
  const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
    value.slice(position),
  );
  return match === null ? null : position + match[0].length;
}

function jsonStringAt(
  value: string,
  position: number,
): { readonly value: string; readonly next: number } | null {
  if (value[position] !== '"') return null;
  let cursor = position + 1;
  while (cursor < value.length) {
    if (value[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (value[cursor] === '"') {
      const source = value.slice(position, cursor + 1);
      try {
        return { value: JSON.parse(source) as string, next: cursor + 1 };
      } catch {
        return null;
      }
    }
    cursor += 1;
  }
  return null;
}

function skipWhitespace(value: string, position: number): number {
  while (/\s/u.test(value[position] ?? "")) position += 1;
  return position;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid request");
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET, POST" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
