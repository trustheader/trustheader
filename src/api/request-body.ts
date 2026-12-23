import { readBoundedBytes } from "../shared/bounded-response";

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
  if (bytes === null) return null;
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
