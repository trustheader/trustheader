import { decodeTxtPresentation } from "../assessment/checks/txt";
import { defaultFetch } from "../shared/fetcher";

// Keep list reads below the Free plan's 50-subrequest ceiling, even though this project uses Paid.
const MAX_LIST_PAGES = 20;
const LIST_PAGE_SIZE = 100;

export interface ExactValueDnsPublisher {
  read(name: string, type: string): Promise<readonly string[]>;
  replace(
    name: string,
    type: string,
    expected: readonly string[],
    proposed: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<"applied" | "already-applied" | "stale-current">;
}

export function createExactValueDnsPublisher(options: {
  readonly apiToken: string;
  readonly zoneId: string;
  readonly fetch?: typeof fetch;
  readonly apiBase?: string;
}): ExactValueDnsPublisher {
  const token = options.apiToken.trim();
  const zoneId = options.zoneId.trim();
  if (token === "" || zoneId === "") throw new Error("exact DNS publisher requires credentials");
  const fetcher = options.fetch ?? defaultFetch;
  const apiBase = (options.apiBase ?? "https://api.cloudflare.com/client/v4").replace(/\/$/u, "");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const records = async (
    name: string,
    type: string,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; content: string }>> => {
    const found: Array<{ id: string; content: string }> = [];
    const deadline = signal ?? AbortSignal.timeout(5_000);
    let totalPages: number | undefined;
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const response = await fetcher(
        `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}&page=${page}&per_page=${LIST_PAGE_SIZE}`,
        { headers, signal: deadline },
      );
      const body: unknown = response.ok ? await response.json() : null;
      if (!response.ok || !validList(body, page)) throw new Error("DNS provider lookup failed");
      if (totalPages !== undefined && body.result_info.total_pages !== totalPages) {
        throw new Error("DNS provider lookup incomplete");
      }
      totalPages = body.result_info.total_pages;
      if (page === 1 && totalPages === 0) return [];
      found.push(
        ...body.result.flatMap((item) =>
          typeof item.id === "string" && typeof item.content === "string"
            ? [{ id: item.id, content: normalizeContent(item.content) }]
            : [],
        ),
      );
      if (page === totalPages) return found;
    }
    throw new Error("DNS provider lookup incomplete");
  };
  return {
    async read(name, type) {
      return values(await records(name, type));
    },
    async replace(name, type, expected, proposed, options) {
      const current = await records(name, type, options?.signal);
      const currentValues = values(current);
      if (sameValues(currentValues, proposed)) return "already-applied";
      if (!sameValues(currentValues, expected)) return "stale-current";
      const response = await fetcher(
        `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records/batch`,
        {
          method: "POST",
          headers,
          signal: options?.signal ?? AbortSignal.timeout(5_000),
          body: JSON.stringify({
            deletes: current.map((record) => ({ id: record.id })),
            posts: proposed.map((content) => ({
              type,
              name,
              content: quoteTxt(content),
              ttl: 300,
            })),
          }),
        },
      );
      const body: unknown = response.ok ? await response.json() : null;
      if (!response.ok || !validSuccess(body)) throw new Error("DNS provider update failed");
      return "applied";
    },
  };
}

function validList(
  value: unknown,
  page: number,
): value is {
  readonly success: true;
  readonly result: readonly Record<string, unknown>[];
  readonly result_info: { readonly page: number; readonly total_pages: number };
} {
  const info = (value as { result_info?: unknown } | null)?.result_info;
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { success?: unknown }).success === true &&
    Array.isArray((value as { result?: unknown }).result) &&
    typeof info === "object" &&
    info !== null &&
    (info as { page?: unknown }).page === page &&
    Number.isSafeInteger((info as { total_pages?: unknown }).total_pages) &&
    ((info as { total_pages: number }).total_pages >= page ||
      (page === 1 &&
        (info as { total_pages: number }).total_pages === 0 &&
        (value as { result: unknown[] }).result.length === 0))
  );
}
function validSuccess(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && (value as { success?: unknown }).success === true
  );
}
function normalizeContent(value: string): string {
  const trimmed = value.trim();
  const decoded = decodeTxtPresentation(trimmed, { allowUnquoted: true });
  return (
    decoded ?? (trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed)
  );
}
function quoteTxt(value: string): string {
  const chunks: string[] = [];
  const encoder = new TextEncoder();
  let current = "";
  let currentBytes = 0;
  for (const character of value) {
    const charBytes = encoder.encode(character).byteLength;
    if (currentBytes + charBytes > 255) {
      chunks.push(`"${escapeTxtChunk(current)}"`);
      current = character;
      currentBytes = charBytes;
    } else {
      current += character;
      currentBytes += charBytes;
    }
  }
  if (current !== "" || chunks.length === 0) {
    chunks.push(`"${escapeTxtChunk(current)}"`);
  }
  return chunks.join(" ");
}
function escapeTxtChunk(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
function values(records: readonly { readonly content: string }[]): readonly string[] {
  return records.map((record) => record.content).sort();
}
export function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}
