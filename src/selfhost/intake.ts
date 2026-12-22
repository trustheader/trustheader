// The internal intake of the self-hosted flavour: it stands where Email Routing stands on
// Cloudflare, handing one raw message to the existing ingest handler. It is never a public surface.

/** Cloudflare Email Routing's inbound message limit. */
export const MAX_INTAKE_BYTES = 25 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;

export const CAPABILITIES = Object.freeze({
  mailbox_polling: "unavailable",
  smtp_listener: "unavailable",
  generic_oidc: "unavailable",
  alert_email: "unavailable",
  smtp_probe: "unavailable",
  dns_publication: "unavailable",
  pending_changes: "unavailable",
  chat_callbacks: "unavailable",
  blocklist_checks: "unavailable",
});

export interface IntakeMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export interface IntakeEnvironment {
  readonly INTAKE_TOKEN?: string;
}

const reply = (status: number, body: Record<string, unknown>): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function authorised(request: Request, token: string): Promise<boolean> {
  const [given, expected] = await Promise.all([
    digest(request.headers.get("authorization") ?? ""),
    digest(`Bearer ${token}`),
  ]);
  return (
    given.reduce((difference, byte, index) => difference | (byte ^ (expected[index] ?? 0)), 0) === 0
  );
}

/** Reads the body, abandoning it as soon as it passes the limit whatever length it declared. */
async function readBounded(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The message's top-level header block, unfolded. Lines that are not valid headers are dropped. */
export function topLevelHeaders(raw: Uint8Array): Headers {
  const text = new TextDecoder("utf-8").decode(raw.subarray(0, MAX_HEADER_BYTES));
  const block = text.split(/\r?\n\r?\n/u, 1)[0] ?? "";
  const headers = new Headers();
  for (const line of block.replace(/\r?\n(?=[ \t])/gu, "").split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    try {
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    } catch {
      // A hostile or non-Latin-1 header is not evidence; the raw bytes are still archived.
    }
  }
  return headers;
}

export async function handleIntake(
  request: Request,
  env: IntakeEnvironment,
  deliver: (message: IntakeMessage) => Promise<void>,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz" && request.method === "GET") return reply(200, { status: "up" });
  const token = env.INTAKE_TOKEN?.trim();
  if (!token) return reply(503, { status: "unavailable" });
  if (!(await authorised(request, token))) return reply(401, { status: "unauthorised" });
  if (url.pathname === "/capabilities" && request.method === "GET") return reply(200, CAPABILITIES);
  if (url.pathname !== "/intake") return reply(404, { status: "not-found" });
  if (request.method !== "POST") return reply(405, { status: "method-not-allowed" });
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (from === null || !to) return reply(400, { status: "invalid-envelope" });
  const bytes = await readBounded(request, MAX_INTAKE_BYTES);
  if (bytes === null) return reply(413, { status: "too-large" });
  if (bytes.byteLength === 0) return reply(400, { status: "empty-message" });

  let rejection: string | undefined;
  try {
    await deliver({
      from,
      to,
      headers: topLevelHeaders(bytes),
      raw: new Response(bytes).body as ReadableStream<Uint8Array>,
      rawSize: bytes.byteLength,
      setReject(reason) {
        rejection = reason;
      },
    });
  } catch {
    // The handler logs the safe diagnostics. The sender should retry.
    return reply(503, { status: "unavailable" });
  }
  return rejection === undefined
    ? reply(202, { status: "accepted" })
    : reply(422, { status: "rejected", reason: rejection });
}
