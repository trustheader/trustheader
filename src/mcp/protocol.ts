export const MCP_MAX_REQUEST_BYTES = 64 * 1024;
export const MCP_MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_TOOL_ITEMS = 50;
export const DEFAULT_TOOL_LIMIT = 25;
export const MAX_DIAGNOSTIC_STRING_CHARS = 512;
export const MCP_PATH = "/mcp";
export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", LATEST_PROTOCOL_VERSION]);

const MAX_CURSOR_LENGTH = 256;
const TRUNCATED_SUFFIX = "... [truncated]";
const encoder = new TextEncoder();

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface PaginatedPage<T> {
  readonly items: readonly T[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
}

export type ValidationResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export function rpcResponse(
  id: string | number,
  result?: unknown,
  error?: { readonly code: number; readonly message: string },
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, ...(error === undefined ? { result } : { error }) },
    200,
  );
}

export function httpError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse({ jsonrpc: "2.0", error: { code, message }, id: null }, status, headers);
}

export function jsonResponse(
  value: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const bytes = encoder.encode(JSON.stringify(value));
  return rawJsonBytesResponse(bytes, status, extraHeaders);
}

export function rawJsonBytesResponse(
  bytes: Uint8Array,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(bytes, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-length": String(bytes.byteLength),
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

export function toolError(id: string | number, message: string): Response {
  return rpcResponse(id, { content: [{ type: "text", text: message }], isError: true });
}

export function boundedToolResult(
  id: string | number,
  value: Record<string, unknown>,
): { readonly response: Response; readonly isError: boolean } {
  const text = JSON.stringify(value);
  const rpcPayload = {
    jsonrpc: "2.0" as const,
    id,
    result: {
      content: [{ type: "text" as const, text }],
      structuredContent: value,
      isError: false,
    },
  };
  const bytes = encoder.encode(JSON.stringify(rpcPayload));
  if (bytes.byteLength > MCP_MAX_RESPONSE_BYTES) {
    return {
      response: toolError(
        id,
        `Tool output exceeded the ${String(MCP_MAX_RESPONSE_BYTES)}-byte serialized JSON-RPC response limit. Narrow the query with a smaller limit or paginate with cursor.`,
      ),
      isError: true,
    };
  }
  return { response: rawJsonBytesResponse(bytes, 200), isError: false };
}

export function boundedRpcResult(
  id: string | number,
  result: unknown,
): { readonly response: Response; readonly isError: boolean } {
  const bytes = encoder.encode(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (bytes.byteLength > MCP_MAX_RESPONSE_BYTES) {
    return {
      response: rpcResponse(id, undefined, {
        code: -32000,
        message: `Response exceeded the ${String(MCP_MAX_RESPONSE_BYTES)}-byte serialized JSON-RPC limit. Narrow the query with a smaller limit or paginate with cursor.`,
      }),
      isError: true,
    };
  }
  return { response: rawJsonBytesResponse(bytes, 200), isError: false };
}

export async function readBoundedBody(
  request: Request,
): Promise<
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too-large" }
  | { readonly kind: "invalid" }
> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MCP_MAX_REQUEST_BYTES)) {
    return { kind: "too-large" };
  }
  if (request.body === null) return { kind: "invalid" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > MCP_MAX_REQUEST_BYTES) {
      await reader.cancel();
      return { kind: "too-large" };
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      kind: "ok",
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    };
  } catch {
    return { kind: "invalid" };
  }
}

export function jsonRpcRequest(value: unknown): JsonRpcRequest | null {
  const row = record(value);
  if (
    row === null ||
    row.jsonrpc !== "2.0" ||
    typeof row.method !== "string" ||
    row.method.length > 128
  ) {
    return null;
  }
  if (row.id !== undefined && typeof row.id !== "string" && typeof row.id !== "number") return null;
  if (typeof row.id === "number" && !Number.isSafeInteger(row.id)) return null;
  if (!exactKeys(row, ["jsonrpc", "id", "method", "params"], true)) return null;
  return {
    jsonrpc: "2.0",
    method: row.method,
    ...(row.id === undefined ? {} : { id: row.id }),
    ...(row.params === undefined ? {} : { params: row.params }),
  };
}

export function notificationResponse(method: string): Response {
  if (!method.startsWith("notifications/")) return httpError(400, -32600, "Invalid notification");
  return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
}

export function isJsonContentType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

export function acceptsMcpResponse(value: string | null): boolean {
  if (value === null || value.trim() === "") return false;
  for (const part of value.toLowerCase().split(",")) {
    const segments = part.split(";").map((segment) => segment.trim());
    const mediaType = segments[0];
    if (mediaType !== "application/json" && mediaType !== "application/*" && mediaType !== "*/*") {
      continue;
    }
    const qParam = segments.slice(1).find((segment) => segment.startsWith("q="));
    if (qParam !== undefined) {
      const weight = Number(qParam.slice(2).trim());
      if (!Number.isFinite(weight) || weight <= 0) continue;
    }
    return true;
  }
  return false;
}

export function encodeOffsetCursor(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Cursor offset must be a non-negative safe integer.");
  }
  const bytes = encoder.encode(JSON.stringify({ v: 1, o: offset }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodeOffsetCursor(raw: unknown, fieldName = "cursor"): ValidationResult<number> {
  if (raw === undefined) return { ok: true, value: 0 };
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(raw)
  ) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': expected a valid pagination cursor.`,
    };
  }
  try {
    const padded = raw
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(raw.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    const obj = record(parsed);
    if (
      obj === null ||
      !exactKeys(obj, ["v", "o"]) ||
      obj.v !== 1 ||
      typeof obj.o !== "number" ||
      !Number.isSafeInteger(obj.o) ||
      obj.o < 0
    ) {
      return {
        ok: false,
        error: `Invalid parameter '${fieldName}': expected a valid pagination cursor.`,
      };
    }
    return { ok: true, value: obj.o };
  } catch {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': expected a valid pagination cursor.`,
    };
  }
}

export function paginateItems<T>(
  sourceItems: readonly T[],
  options: {
    readonly offset: number;
    readonly limit: number;
    readonly totalCount?: number;
    readonly sliceFromZero?: boolean;
    readonly hasMore?: boolean;
  },
): PaginatedPage<T> {
  const items = options.sliceFromZero
    ? sourceItems.slice(0, options.limit)
    : sourceItems.slice(options.offset, options.offset + options.limit);
  const totalCount = options.totalCount ?? sourceItems.length;
  const hasMore =
    options.hasMore !== undefined ? options.hasMore : options.offset + items.length < totalCount;
  return {
    items,
    totalCount,
    truncated: hasMore,
    nextCursor: hasMore ? encodeOffsetCursor(options.offset + items.length) : null,
  };
}

export function parseListMethodCursor(params: unknown): ValidationResult<number> {
  if (params === undefined) return { ok: true, value: 0 };
  const obj = record(params);
  if (obj === null) {
    return { ok: false, error: "Invalid params: expected an object." };
  }
  const unknownError = validateAllowedKeys(obj, ["cursor"]);
  if (unknownError !== null) return { ok: false, error: unknownError };
  return decodeOffsetCursor(obj.cursor, "cursor");
}

export function validateAllowedKeys(
  args: Record<string, unknown>,
  allowed: readonly string[],
): string | null {
  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(args).filter((key) => !allowedSet.has(key));
  if (unexpected.length === 0) return null;
  const first = unexpected[0] ?? "";
  return allowed.length === 0
    ? `Unknown parameter '${first}': this tool accepts no parameters.`
    : `Unknown parameter '${first}'. Allowed parameters: ${allowed.join(", ")}.`;
}

export function validateLimit(
  raw: unknown,
  defaultLimit = DEFAULT_TOOL_LIMIT,
  maxLimit = MAX_TOOL_ITEMS,
): ValidationResult<number> {
  if (raw === undefined) return { ok: true, value: defaultLimit };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > maxLimit) {
    return {
      ok: false,
      error: `Invalid parameter 'limit': must be an integer between 1 and ${String(maxLimit)}.`,
    };
  }
  return { ok: true, value: raw };
}

export function validateRequiredDomain(
  raw: unknown,
  fieldName = "policyDomain",
): ValidationResult<string> {
  if (raw === undefined) {
    return { ok: false, error: `Missing required parameter '${fieldName}'.` };
  }
  const domain = normalizedDomain(raw);
  if (domain === null) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': must be a valid DNS domain name.`,
    };
  }
  return { ok: true, value: domain };
}

export function validateOptionalDomain(
  raw: unknown,
  fieldName = "policyDomain",
): ValidationResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const domain = normalizedDomain(raw);
  if (domain === null) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': must be a valid DNS domain name.`,
    };
  }
  return { ok: true, value: domain };
}

export function validatePositiveInteger(
  raw: unknown,
  fieldName: string,
  maxValue = Number.MAX_SAFE_INTEGER,
): ValidationResult<number> {
  if (raw === undefined) {
    return { ok: false, error: `Missing required parameter '${fieldName}'.` };
  }
  if (!positiveSafeInteger(raw) || raw > maxValue) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': must be a positive integer.`,
    };
  }
  return { ok: true, value: raw };
}

export function validateOptionalEnum<T extends string>(
  raw: unknown,
  fieldName: string,
  allowed: readonly T[],
): ValidationResult<T | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': must be one of ${allowed.join(", ")}.`,
    };
  }
  return { ok: true, value: raw as T };
}

export function validateRequiredString(
  raw: unknown,
  fieldName: string,
  maxLength = 128,
): ValidationResult<string> {
  if (raw === undefined) {
    return { ok: false, error: `Missing required parameter '${fieldName}'.` };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `Invalid parameter '${fieldName}': must be a non-empty string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return {
      ok: false,
      error: `Invalid parameter '${fieldName}': must be a non-empty string up to ${String(maxLength)} characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

export function validateOptionalString(
  raw: unknown,
  fieldName: string,
  maxLength = 128,
): ValidationResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  return validateRequiredString(raw, fieldName, maxLength);
}

export function normalizedDomain(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 253) return null;
  const domain = value.trim().toLowerCase();
  if (
    domain === "" ||
    domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    return null;
  }
  return domain;
}

export function configuredTenant(value: string | undefined): string | null {
  const tenant = value?.trim();
  return tenant === undefined || tenant === "" || tenant.length > 128 ? null : tenant;
}

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function exactKeys(
  row: Record<string, unknown>,
  allowed: readonly string[],
  optional = false,
): boolean {
  const allowedSet = new Set(allowed);
  return (
    Object.keys(row).every((key) => allowedSet.has(key)) &&
    (optional || Object.keys(row).length === allowed.length)
  );
}

export function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function boundedDiagnosticString(
  value: unknown,
  maxChars = MAX_DIAGNOSTIC_STRING_CHARS,
): string | null {
  if (value === null || value === undefined || typeof value !== "string") return null;
  if (value.length <= maxChars) return value;
  const prefixLength = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  return `${value.slice(0, prefixLength)}${TRUNCATED_SUFFIX}`;
}

export function safeString(value: unknown, maxChars = 512): string {
  return typeof value === "string" ? value.slice(0, maxChars) : "";
}

export function safeNullableString(value: unknown, maxChars = 512): string | null {
  return value === null || value === undefined ? null : safeString(value, maxChars);
}

export function safeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function safeNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : safeNumber(value);
}

export function pick(
  row: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, safeScalar(row[key])]));
}

export function safeScalar(value: unknown): string | number | boolean | null {
  if (typeof value === "string") return value.slice(0, 2048);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return null;
}

export function redactEmailLocalPart(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed.includes("@")) return trimmed.slice(0, 128);
  const atIndex = trimmed.lastIndexOf("@");
  const domain = trimmed.slice(atIndex + 1).trim();
  return domain === "" ? "[redacted]" : `[redacted]@${domain.slice(0, 128)}`;
}
