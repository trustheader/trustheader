import type { Resolver } from '../shared/resolver';
import { equalIpGroups, formatIpv6, parseIpv6 } from '../shared/ip';

export type ReverseDnsState =
  'confirmed' | 'missing-ptr' | 'forward-mismatch' | 'lookup-failed';

export type SendingPlatformShape =
  | 'mail-transfer-agent'
  | 'outbound-relay'
  | 'address-derived-host'
  | 'unclassified';

export interface ReverseDnsResult {
  readonly address: string;
  readonly state: ReverseDnsState;
  readonly ptr: string | null;
  readonly forwardAddresses: readonly string[];
  readonly platform: SendingPlatformShape | null;
  readonly failure: string | null;
}

export async function resolveReverseDns(
  address: string,
  resolver: Resolver,
): Promise<ReverseDnsResult> {
  const parsed = parseIpv4(address);
  if (parsed !== null) {
    const normalizedAddress = parsed.join('.');
    const reverseName = `${[...parsed].reverse().join('.')}.in-addr.arpa`;
    let ptrResponse;
    try {
      ptrResponse = await resolver.query(reverseName, 'PTR');
    } catch {
      return lookupFailed(normalizedAddress, null, 'PTR lookup failed.');
    }
    if (
      ptrResponse.transport !== 'json' ||
      (ptrResponse.message.Status !== 0 && ptrResponse.message.Status !== 3)
    ) {
      return lookupFailed(normalizedAddress, null, 'PTR lookup failed.');
    }
    const ptrs = normalizedPtrHostnames(ptrResponse.message.Answer ?? []);
    if (ptrs.length === 0) {
      return missingPtr(normalizedAddress);
    }
    let firstMismatch:
      { ptr: string; forwardAddresses: readonly string[] } | undefined;
    let failedPtr: string | undefined;
    for (const ptr of ptrs) {
      let forward;
      try {
        forward = await resolver.query(ptr, 'A');
      } catch {
        failedPtr ??= ptr;
        continue;
      }
      if (
        forward.transport !== 'json' ||
        (forward.message.Status !== 0 && forward.message.Status !== 3)
      ) {
        failedPtr ??= ptr;
        continue;
      }
      const forwardAddresses = (forward.message.Answer ?? [])
        .filter(({ type }) => type === 1)
        .map(({ data }) => parseIpv4(data))
        .filter((value): value is readonly number[] => value !== null)
        .map((value) => value.join('.'));
      if (forwardAddresses.includes(normalizedAddress)) {
        return {
          address: normalizedAddress,
          state: 'confirmed',
          ptr,
          forwardAddresses,
          platform: classifyHostnameShape(ptr),
          failure: null,
        };
      }
      firstMismatch ??= { ptr, forwardAddresses };
    }
    if (failedPtr !== undefined) {
      return lookupFailed(
        normalizedAddress,
        failedPtr,
        'Forward-confirmation lookup failed.',
      );
    }
    const mismatch = firstMismatch;
    if (mismatch !== undefined) {
      return forwardMismatch(
        normalizedAddress,
        mismatch.ptr,
        mismatch.forwardAddresses,
      );
    }
  }
  const ipv6 = parseIpv6(address);
  if (ipv6 !== null) {
    const normalizedAddress = formatIpv6(ipv6, { ipv4MappedDotted: true });
    const reverseName = `${ipv6
      .map((group) => group.toString(16).padStart(4, '0'))
      .join('')
      .split('')
      .reverse()
      .join('.')}.ip6.arpa`;
    let ptrResponse;
    try {
      ptrResponse = await resolver.query(reverseName, 'PTR');
    } catch {
      return lookupFailed(normalizedAddress, null, 'PTR lookup failed.');
    }
    if (
      ptrResponse.transport !== 'json' ||
      (ptrResponse.message.Status !== 0 && ptrResponse.message.Status !== 3)
    ) {
      return lookupFailed(normalizedAddress, null, 'PTR lookup failed.');
    }
    const ptrs = normalizedPtrHostnames(ptrResponse.message.Answer ?? []);
    if (ptrs.length === 0) {
      return missingPtr(normalizedAddress);
    }
    let firstMismatch:
      { ptr: string; forwardAddresses: readonly string[] } | undefined;
    let failedPtr: string | undefined;
    for (const ptr of ptrs) {
      let forward;
      try {
        forward = await resolver.query(ptr, 'AAAA');
      } catch {
        failedPtr ??= ptr;
        continue;
      }
      if (
        forward.transport !== 'json' ||
        (forward.message.Status !== 0 && forward.message.Status !== 3)
      ) {
        failedPtr ??= ptr;
        continue;
      }
      const forwardGroups = (forward.message.Answer ?? [])
        .filter(({ type }) => type === 28)
        .map(({ data }) => parseIpv6(data))
        .filter((value): value is readonly number[] => value !== null);
      const forwardAddresses = forwardGroups.map((groups) =>
        formatIpv6(groups, { ipv4MappedDotted: true }),
      );
      if (forwardGroups.some((value) => equalIpGroups(value, ipv6))) {
        return {
          address: normalizedAddress,
          state: 'confirmed',
          ptr,
          forwardAddresses,
          platform: classifyHostnameShape(ptr),
          failure: null,
        };
      }
      firstMismatch ??= { ptr, forwardAddresses };
    }
    if (failedPtr !== undefined) {
      return lookupFailed(
        normalizedAddress,
        failedPtr,
        'Forward-confirmation lookup failed.',
      );
    }
    const mismatch = firstMismatch;
    if (mismatch !== undefined) {
      return forwardMismatch(
        normalizedAddress,
        mismatch.ptr,
        mismatch.forwardAddresses,
      );
    }
  }
  return lookupFailed(address, null, 'Source address is invalid.');
}

function lookupFailed(
  address: string,
  ptr: string | null,
  failure: string,
): ReverseDnsResult {
  return {
    address,
    state: 'lookup-failed',
    ptr,
    forwardAddresses: [],
    platform: ptr === null ? null : classifyHostnameShape(ptr),
    failure,
  };
}

function missingPtr(address: string): ReverseDnsResult {
  return {
    address,
    state: 'missing-ptr',
    ptr: null,
    forwardAddresses: [],
    platform: null,
    failure: null,
  };
}

function forwardMismatch(
  address: string,
  ptr: string,
  forwardAddresses: readonly string[],
): ReverseDnsResult {
  return {
    address,
    state: 'forward-mismatch',
    ptr,
    forwardAddresses,
    platform: classifyHostnameShape(ptr),
    failure: 'PTR hostname did not resolve back to the source address.',
  };
}

function normalizedPtrHostnames(
  records: readonly { readonly type: number; readonly data: string }[],
): readonly string[] {
  return [
    ...new Set(
      records
        .filter(({ type }) => type === 12)
        .map(({ data }) => normalizeHostname(data))
        .filter((hostname): hostname is string => hostname !== null),
    ),
  ].sort();
}

export function classifyHostnameShape(hostname: string): SendingPlatformShape {
  const normalized = hostname.toLowerCase();
  const tokens = normalized.split(/[.-]/);
  if (
    tokens.some((token) =>
      ['outbound', 'relay', 'mailout', 'smtpout', 'out'].includes(token),
    )
  ) {
    return 'outbound-relay';
  }
  if (
    tokens.some((token) => ['mail', 'smtp', 'mta', 'mx'].includes(token)) ||
    tokens.some((token) => /^(?:mail|smtp|mta|mx)\d+$/.test(token))
  ) {
    return 'mail-transfer-agent';
  }
  const firstLabel = normalized.split('.')[0] ?? '';
  if (
    /^(?:ip|host|static|dynamic|cust)?[-_]?\d{1,3}(?:[-_]\d{1,3}){3}(?:[-_]|$)/.test(
      firstLabel,
    )
  ) {
    return 'address-derived-host';
  }
  return 'unclassified';
}

function parseIpv4(value: string): readonly number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function normalizeHostname(value: string): string | null {
  const hostname = value.toLowerCase().replace(/\.$/, '');
  if (
    hostname === '' ||
    hostname.length > 253 ||
    hostname
      .split('.')
      .some(
        (label) =>
          label.length === 0 ||
          label.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  ) {
    return null;
  }
  return hostname;
}
