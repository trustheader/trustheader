import { defaultFetch } from '../shared/fetcher';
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
  | { readonly status: 'created' }
  | { readonly status: 'already-present' }
  | { readonly status: 'failed'; readonly detail: string };

export type RemoveOutcome =
  | { readonly status: 'deleted' }
  | { readonly status: 'already-absent' }
  | { readonly status: 'failed'; readonly detail: string };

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
}

const DEFAULT_API_BASE = 'https://api.cloudflare.com/client/v4';
/** A hung provider call must not hold the add-domain request open. */
const REQUEST_TIMEOUT_MS = 5_000;

export function createAuthorizationPublisher(
  config: AuthorizationPublisherConfig,
): AuthorizationPublisher {
  const apiToken = config.apiToken.trim();
  const zoneId = config.zoneId.trim();
  if (apiToken === '' || zoneId === '') {
    throw new Error(
      'authorization publisher requires an API token and zone id',
    );
  }
  const doFetch = config.fetch ?? defaultFetch;
  const apiBase = (config.apiBase ?? DEFAULT_API_BASE).replace(/\/$/u, '');
  const headers = {
    authorization: `Bearer ${apiToken}`,
    'content-type': 'application/json',
  } as const;

  return {
    async publish(name, value) {
      try {
        const listUrl = `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records?type=TXT&name=${encodeURIComponent(name)}`;
        const listResponse = await doFetch(listUrl, {
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!listResponse.ok) {
          return failed(
            `DNS record lookup returned ${String(listResponse.status)}`,
          );
        }
        const listBody: CloudflareListResponse = await listResponse.json();
        if (listBody.success !== true || !Array.isArray(listBody.result)) {
          return failed('DNS record lookup was rejected');
        }
        const existing = (listBody.result as CloudflareDnsRecord[]).some(
          (record) =>
            typeof record.content === 'string' &&
            unquote(record.content) === unquote(value),
        );
        if (existing) return { status: 'already-present' };

        const createResponse = await doFetch(
          `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records`,
          {
            method: 'POST',
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            body: JSON.stringify({
              type: 'TXT',
              name,
              content: quoteForZone(value),
              ttl: 3600,
              comment: 'DMARC external reporting authorization',
            }),
          },
        );
        if (!createResponse.ok) {
          return failed(
            `DNS record creation returned ${String(createResponse.status)}`,
          );
        }
        const createBody: { success?: unknown } = await createResponse.json();
        if (createBody.success !== true) {
          return failed('DNS record creation was rejected');
        }

        const readBackResponse = await doFetch(listUrl, {
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!readBackResponse.ok) {
          return failed(
            `DNS record read-back returned ${String(readBackResponse.status)}`,
          );
        }
        const readBackBody: CloudflareListResponse =
          await readBackResponse.json();
        if (
          readBackBody.success !== true ||
          !Array.isArray(readBackBody.result)
        ) {
          return failed('DNS record read-back was rejected');
        }
        const verified = (readBackBody.result as CloudflareDnsRecord[]).some(
          (record) =>
            typeof record.content === 'string' &&
            unquote(record.content) === unquote(value),
        );
        return verified
          ? { status: 'created' }
          : failed('DNS record creation could not be verified');
      } catch {
        return failed('The DNS provider could not be reached');
      }
    },
    async remove(name, value) {
      try {
        const listUrl = `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records?type=TXT&name=${encodeURIComponent(name)}`;
        const listResponse = await doFetch(listUrl, {
          headers,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!listResponse.ok) {
          return removeFailed(
            `DNS record lookup returned ${String(listResponse.status)}`,
          );
        }
        const listBody: CloudflareListResponse = await listResponse.json();
        if (listBody.success !== true || !Array.isArray(listBody.result)) {
          return removeFailed('DNS record lookup was rejected');
        }
        const matches = (listBody.result as CloudflareDnsRecord[]).filter(
          (record) =>
            typeof record.content === 'string' &&
            unquote(record.content) === unquote(value),
        );
        if (
          matches.some(
            (record) =>
              typeof record.id !== 'string' || record.id.trim() === '',
          )
        ) {
          return removeFailed(
            'DNS record deletion could not identify a matching record',
          );
        }
        const matchingIds = matches.map((record) => record.id as string);
        if (matchingIds.length === 0) return { status: 'already-absent' };
        for (const id of matchingIds) {
          const deleteResponse = await doFetch(
            `${apiBase}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`,
            {
              method: 'DELETE',
              headers,
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            },
          );
          if (!deleteResponse.ok) {
            return removeFailed(
              `DNS record deletion returned ${String(deleteResponse.status)}`,
            );
          }
          const deleteBody: { success?: unknown } = await deleteResponse.json();
          if (deleteBody.success !== true) {
            return removeFailed('DNS record deletion was rejected');
          }
        }
        return { status: 'deleted' };
      } catch {
        return removeFailed('The DNS provider could not be reached');
      }
    },
  };
}

/** Never surfaces provider detail that could carry credential material. */
function failed(detail: string): PublishOutcome {
  return { status: 'failed', detail };
}

function removeFailed(detail: string): RemoveOutcome {
  return { status: 'failed', detail };
}

/**
 * A DMARC authorisation value contains a semicolon, which starts a comment in
 * zone-file syntax, so an unquoted value is ambiguous and the provider's
 * editor flags it. Quoting resolves to the identical character string on the
 * wire, verified against records stored both ways.
 */
function quoteForZone(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed
    : `"${trimmed}"`;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1
    ? trimmed.slice(1, -1)
    : trimmed;
}
