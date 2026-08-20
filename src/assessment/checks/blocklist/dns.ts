import { readBoundedResponseText } from '../../../shared/bounded-response';
import { defaultFetch } from '../../../shared/fetcher';
import { formatIpv6, parseIpv4, parseIpv6 } from '../../../shared/ip';
import type { Resolver } from '../../../shared/resolver';
import type {
  BlocklistDnsJsonMessage,
  BlocklistDnsRecord,
  BlocklistDnsResolver,
  BlocklistDnsResponse,
} from './types';

const DEFAULT_ZONE = 'zen.dq.spamhaus.net';
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface DqsQueryOptions {
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Build the DQS DNS name without exposing the deployment key in any result.
 * The key is a hostname label by design; the IP is reversed before it.
 */
export function dqsQueryName(
  ip: string,
  key: string,
  zone: string = DEFAULT_ZONE,
): string | null {
  if (!isDnsLabel(key) || !isDnsName(zone)) return null;
  const ipv4 = parseIpv4(ip);
  if (ipv4 !== null) {
    return `${[...ipv4].reverse().join('.')}.${key}.${zone}`;
  }
  const ipv6 = parseIpv6(ip);
  if (ipv6 === null) return null;
  const nibbles = ipv6
    .map((group) => group.toString(16).padStart(4, '0'))
    .join('');
  return `${Array.from(nibbles).reverse().join('.')}.${key}.${zone}`;
}

export function normaliseBlocklistIp(value: string): string | null {
  const ipv4 = parseIpv4(value);
  if (ipv4 !== null) return ipv4.join('.');
  const ipv6 = parseIpv6(value);
  return ipv6 === null ? null : formatIpv6(ipv6);
}

/**
 * Direct DoH adapter used only when the wiring pass cannot provide the shared
 * resolver. It deliberately falls back to defaultFetch, never to a detached
 * global fetch reference.
 */
export function createDohBlocklistResolver(
  endpoint: string,
  options: DqsQueryOptions = {},
): BlocklistDnsResolver {
  const url = parseHttpsEndpoint(endpoint);
  const fetcher = options.fetcher ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('Blocklist DoH timeout is invalid.');
  }

  return {
    async query(name: string): Promise<BlocklistDnsResponse> {
      const queryUrl = new URL(url);
      queryUrl.searchParams.set('name', name);
      queryUrl.searchParams.set('type', 'A');
      const response = await fetcher(queryUrl, {
        method: 'GET',
        headers: { Accept: 'application/dns-json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error('Blocklist DoH request failed.');
      }
      const body = await readBoundedResponseText(
        response,
        MAX_RESPONSE_BYTES,
        'Blocklist DoH response exceeded its safety ceiling.',
      );
      return {
        transport: 'json',
        message: parseJsonMessage(body),
      };
    },
  };
}

/**
 * Adapt the canonical assessment resolver to the narrow DNSBL seam. The
 * resolver remains the sole owner of DoH endpoints, retries and its bounded
 * connection pool; this adapter only fixes the record type and removes the
 * resolver-selection metadata that the blocklist classifier does not need.
 */
export function createSharedBlocklistResolver(
  resolver: Resolver,
): BlocklistDnsResolver {
  return {
    async query(name: string): Promise<BlocklistDnsResponse> {
      const response = await resolver.query(name, 'A');
      if (response.transport === 'wire') {
        return { transport: 'wire', message: response.message };
      }
      return {
        transport: 'json',
        message: {
          Status: response.message.Status,
          ...(response.message.Answer === undefined
            ? {}
            : { Answer: response.message.Answer }),
        },
      };
    },
  };
}

function parseHttpsEndpoint(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Blocklist DoH endpoint is invalid.');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Blocklist DoH endpoint is invalid.');
  }
  return parsed;
}

function parseJsonMessage(body: string): BlocklistDnsJsonMessage {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    throw new Error('Blocklist DoH response was not valid JSON.');
  }
  if (!isRecord(value) || !isFiniteNumber(value.Status)) {
    throw new Error('Blocklist DoH response shape is invalid.');
  }
  const answer = value.Answer;
  if (answer === undefined) return { Status: value.Status };
  if (!Array.isArray(answer) || !answer.every(isDnsRecord)) {
    throw new Error('Blocklist DoH answer shape is invalid.');
  }
  return { Status: value.Status, Answer: answer };
}

function isDnsRecord(value: unknown): value is BlocklistDnsRecord {
  return (
    isRecord(value) &&
    isFiniteNumber(value.type) &&
    typeof value.data === 'string'
  );
}

function isDnsName(value: string): boolean {
  if (value.length === 0 || value.length > 253 || value.includes('..')) {
    return false;
  }
  return value.split('.').every(isDnsLabel);
}

function isDnsLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 63 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
