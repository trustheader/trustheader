import { defaultFetch } from "../shared/fetcher";
/**
 * Publishes external reporting authorization records into the zone the
 * platform operates. The record lives in the reporting infrastructure zone,
 * never the customer's, so the customer has no authority to write it and the
 * platform must.
 */

export interface AuthorizationPublisherConfig {
  readonly apiToken: string;
  readonly zoneId: string;
  readonly fetch?: typeof fetch;
  readonly apiBase?: string;
}

export type PublishOutcome =
  | { readonly status: "created" }
  | { readonly status: "already-present" }
  | { readonly status: "failed"; readonly detail: string };

export type RemoveOutcome =
  | { readonly status: "deleted" }
  | { readonly status: "already-absent" }
  | { readonly status: "failed"; readonly detail: string };

export interface AuthorizationPublisher {
  publish(name: string, value: string): Promise<PublishOutcome>;
  remove(name: string, value: string): Promise<RemoveOutcome>;
}

interface CloudflareDnsRecord {
  readonly id?: unknown;
  readonly content?: unknown;
}

interface CloudflareListResponse {
  readonly success?: unknown;
  readonly result?: unknown;
  readonly result_info?: {
    readonly page?: unknown;
    readonly total_pages?: unknown;
  };
}

interface CloudflareDeleteResponse {
  readonly success?: unknown;
  readonly result?: unknown;
  readonly errors?: unknown;
  readonly messages?: unknown;
}

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
/** A hung provider call must not hold the add-domain request open. */
const REQUEST_TIMEOUT_MS = 5_000;
// Eight list calls plus at most 32 deletes stay below the 50-subrequest Free limit.
const MAX_LIST_PAGES = 8;
const MAX_DELETE_RECORDS = 32;
const RECORDS_PER_PAGE = 100;

export function createAuthorizationPublisher(
  config: AuthorizationPublisherConfig,
): AuthorizationPublisher {
  const apiToken = config.apiToken.trim();
  const zoneId = config.zoneId.trim();
  if (apiToken === "" || zoneId === "") {
    throw new Error("authorization publisher requires an API token and zone id");
  }
  const doFetch = config.fetch ?? defaultFetch;
  const apiBase = (config.apiBase ?? DEFAULT_API_BASE).replace(/\/$/u, "");
  const headers = {
    authorization: `Bearer ${apiToken}`,
    "content-type": "application/json",
  } as const;

  async function listRecords(
    name: string,
    phase: string,
  ): Promise<
    | { readonly complete: true; readonly records: CloudflareDnsRecord[] }
    | { readonly complete: false; readonly detail: string }
  > {
    const records: CloudflareDnsRecord[] = [];
    for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
      const url = `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records?type=TXT&name=${encodeURIComponent(name)}&page=${String(page)}&per_page=${String(RECORDS_PER_PAGE)}`;
      const response = await doFetch(url, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        return {
          complete: false,
          detail: `DNS record ${phase} returned ${String(response.status)}`,
        };
      }
      const body: CloudflareListResponse = await response.json();
      const reportedPage = body.result_info?.page;
      const totalPages = body.result_info?.total_pages;
      if (
        body.success !== true ||
        !Array.isArray(body.result) ||
        reportedPage !== page ||
        typeof totalPages !== "number" ||
        !Number.isSafeInteger(totalPages) ||
        (totalPages < page && !(page === 1 && totalPages === 0 && body.result.length === 0))
      ) {
        return { complete: false, detail: `DNS record ${phase} was rejected or incomplete` };
      }
      if (totalPages === 0) return { complete: true, records };
      records.push(...(body.result as CloudflareDnsRecord[]));
      if (page === totalPages) return { complete: true, records };
    }
    return { complete: false, detail: `DNS record ${phase} exceeded the page limit` };
  }

  return {
    async publish(name, value) {
      try {
        const lookup = await listRecords(name, "lookup");
        if (!lookup.complete) return failed(lookup.detail);
        const existing = lookup.records.some(
          (record) =>
            typeof record.content === "string" && unquote(record.content) === unquote(value),
        );
        if (existing) return { status: "already-present" };

        const createResponse = await doFetch(
          `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records`,
          {
            method: "POST",
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            body: JSON.stringify({
              type: "TXT",
              name,
              content: quoteForZone(value),
              ttl: 3600,
              comment: "DMARC external reporting authorization",
            }),
          },
        );
        if (!createResponse.ok) {
          return failed(`DNS record creation returned ${String(createResponse.status)}`);
        }
        const createBody: { success?: unknown } = await createResponse.json();
        if (createBody.success !== true) {
          return failed("DNS record creation was rejected");
        }

        const readBack = await listRecords(name, "read-back");
        if (!readBack.complete) return failed(readBack.detail);
        const verified = readBack.records.some(
          (record) =>
            typeof record.content === "string" && unquote(record.content) === unquote(value),
        );
        return verified
          ? { status: "created" }
          : failed("DNS record creation could not be verified");
      } catch {
        return failed("The DNS provider could not be reached");
      }
    },
    async remove(name, value) {
      try {
        const lookup = await listRecords(name, "lookup");
        if (!lookup.complete) return removeFailed(lookup.detail);
        const matches = lookup.records.filter(
          (record) =>
            typeof record.content === "string" && unquote(record.content) === unquote(value),
        );
        if (matches.some((record) => typeof record.id !== "string" || record.id.trim() === "")) {
          return removeFailed("DNS record deletion could not identify a matching record");
        }
        const matchingIds = [...new Set(matches.map((record) => record.id as string))];
        if (matchingIds.length > MAX_DELETE_RECORDS) {
          return removeFailed("DNS record deletion exceeded the record limit");
        }
        if (matchingIds.length === 0) return { status: "already-absent" };
        for (const id of matchingIds) {
          const deleteResponse = await doFetch(
            `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`,
            {
              method: "DELETE",
              headers,
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            },
          );
          if (!deleteResponse.ok) {
            return removeFailed(`DNS record deletion returned ${String(deleteResponse.status)}`);
          }
          const deleteBody: CloudflareDeleteResponse = await deleteResponse.json();
          const resultId =
            typeof deleteBody.result === "object" &&
            deleteBody.result !== null &&
            "id" in deleteBody.result
              ? deleteBody.result.id
              : undefined;
          if (
            deleteBody.success !== true ||
            resultId !== id ||
            !Array.isArray(deleteBody.errors) ||
            deleteBody.errors.length !== 0 ||
            !Array.isArray(deleteBody.messages) ||
            deleteBody.messages.length !== 0
          ) {
            return removeFailed("DNS record deletion was rejected");
          }
        }
        return { status: "deleted" };
      } catch {
        return removeFailed("The DNS provider could not be reached");
      }
    },
  };
}

/** Never surfaces provider detail that could carry credential material. */
function failed(detail: string): PublishOutcome {
  return { status: "failed", detail };
}

function removeFailed(detail: string): RemoveOutcome {
  return { status: "failed", detail };
}

/**
 * A DMARC authorisation value contains a semicolon, which starts a comment in
 * zone-file syntax, so an unquoted value is ambiguous and the provider's
 * editor flags it. Quoting resolves to the identical character string on the
 * wire, verified against records stored both ways.
 */
function quoteForZone(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed : `"${trimmed}"`;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1
    ? trimmed.slice(1, -1)
    : trimmed;
}
