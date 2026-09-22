import { defaultFetch } from "../shared/fetcher";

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
    const response = await fetcher(
      `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}`,
      { headers, signal: signal ?? AbortSignal.timeout(5_000) },
    );
    const body: unknown = response.ok ? await response.json() : null;
    if (!response.ok || !validList(body)) throw new Error("DNS provider lookup failed");
    return body.result.flatMap((item) =>
      typeof item.id === "string" && typeof item.content === "string"
        ? [{ id: item.id, content: normalizeContent(item.content) }]
        : [],
    );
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
): value is { readonly success: true; readonly result: readonly Record<string, unknown>[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { success?: unknown }).success === true &&
    Array.isArray((value as { result?: unknown }).result)
  );
}
function validSuccess(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && (value as { success?: unknown }).success === true
  );
}
function normalizeContent(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}
function quoteTxt(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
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
