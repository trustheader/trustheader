import { readBoundedBytes } from "../shared/bounded-response";
import { apiError } from "./http";

/**
 * Read a request body of at most `maxBytes`. Returns null for one that is missing, too long, cut off
 * by the sender or framed with an unusable Content-Length: all are the caller's invalid request.
 */
export async function readRequestBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)) return null;
  if (request.body === null) return null;
  try {
    return await readBoundedBytes(request.body as ReadableStream<Uint8Array>, maxBytes);
  } catch {
    return null;
  }
}

/** Read a bounded request body as one JSON object, or null when it is anything else. */
export async function readRequestJsonObject(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown> | null> {
  const bytes = await readRequestBytes(request, maxBytes);
  return bytes === null ? null : jsonObject(bytes);
}

/**
 * Read a request body of at most `maxBytes` as one JSON object. A longer body gives the 413 answer,
 * for the handler to return as it is. Anything else that is not a JSON object, a missing or broken
 * upload included, gives null, which each handler answers in its own words.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown> | Response | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    return bodyTooLarge();
  }
  if (request.body === null) return null;
  let bytes: Uint8Array | null;
  try {
    bytes = await readBoundedBytes(request.body as ReadableStream<Uint8Array>, maxBytes);
  } catch {
    return null;
  }
  return bytes === null ? bodyTooLarge() : jsonObject(bytes);
}

function bodyTooLarge(): Response {
  return apiError(413, "invalid-request", "Request body is too large");
}

function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function hasJsonContentType(request: Request): boolean {
  return (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
    "application/json"
  );
}
