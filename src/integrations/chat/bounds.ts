export const CHAT_BODY_MAX_BYTES = 64 * 1024;
export const CHAT_JSON_MAX_DEPTH = 16;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export class ChatInputError extends Error {
  constructor(
    readonly status: 400 | 401 | 413,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export async function readBoundedBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^(?:0|[1-9]\d*)$/u.test(declared)) throw new ChatInputError(400, "invalid-length");
    const length = Number(declared);
    if (!Number.isSafeInteger(length)) throw new ChatInputError(400, "invalid-length");
    if (length > CHAT_BODY_MAX_BYTES) throw new ChatInputError(413, "body-too-large");
  }
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > CHAT_BODY_MAX_BYTES) throw new ChatInputError(413, "body-too-large");
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export function decodeBody(body: Uint8Array): string {
  try {
    return decoder.decode(body);
  } catch {
    throw new ChatInputError(400, "invalid-utf8");
  }
}

export function parseBoundedJson(body: Uint8Array): unknown {
  const text = decodeBody(body);
  assertJsonDepth(text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ChatInputError(400, "malformed-json");
  }
}

function assertJsonDepth(text: string): void {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const character of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === "{" || character === "[") {
      depth += 1;
      if (depth > CHAT_JSON_MAX_DEPTH) throw new ChatInputError(400, "json-too-deep");
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth < 0) throw new ChatInputError(400, "malformed-json");
    }
  }
  if (quoted || escaped || depth !== 0) throw new ChatInputError(400, "malformed-json");
}

export function exactContentType(request: Request, expected: string): boolean {
  return request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === expected;
}

export function boundedString(value: unknown, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maximum ? normalized : null;
}

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
