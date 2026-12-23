import { equalIpGroups, formatIpv6, parseIpv4, parseIpv6 } from "../shared/ip";
import type { Resolver } from "../shared/resolver";

export type ReverseDnsState = "confirmed" | "missing-ptr" | "forward-mismatch" | "lookup-failed";

export type SendingPlatformShape =
  "mail-transfer-agent" | "outbound-relay" | "address-derived-host" | "unclassified";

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
  const ipv4 = parseIpv4(address);
  const sourceGroups = ipv4 ?? parseIpv6(address);
  if (sourceGroups === null) {
    return lookupFailed(address, null, "Source address is invalid.");
  }

  const isIpv4 = ipv4 !== null;
  const parseAddress = isIpv4 ? parseIpv4 : parseIpv6;
  const formatAddress = isIpv4
    ? (groups: readonly number[]) => groups.join(".")
    : (groups: readonly number[]) => formatIpv6(groups, { ipv4MappedDotted: true });
  const normalizedAddress = formatAddress(sourceGroups);
  const reverseName = isIpv4
    ? `${[...sourceGroups].reverse().join(".")}.in-addr.arpa`
    : `${sourceGroups
        .map((group) => group.toString(16).padStart(4, "0"))
        .join("")
        .split("")
        .reverse()
        .join(".")}.ip6.arpa`;
  const forwardType = isIpv4 ? "A" : "AAAA";
  const forwardRecordType = isIpv4 ? 1 : 28;

  let ptrResponse;
  try {
    ptrResponse = await resolver.query(reverseName, "PTR");
  } catch {
    return lookupFailed(normalizedAddress, null, "PTR lookup failed.");
  }
  if (
    ptrResponse.transport !== "json" ||
    (ptrResponse.message.Status !== 0 && ptrResponse.message.Status !== 3)
  ) {
    return lookupFailed(normalizedAddress, null, "PTR lookup failed.");
  }
  const ptrs = normalizedPtrHostnames(ptrResponse.message.Answer ?? []);
  let firstMismatch: { ptr: string; forwardAddresses: readonly string[] } | undefined;
  let failedPtr: string | undefined;
  for (const ptr of ptrs) {
    let forward;
    try {
      forward = await resolver.query(ptr, forwardType);
    } catch {
      failedPtr ??= ptr;
      continue;
    }
    if (
      forward.transport !== "json" ||
      (forward.message.Status !== 0 && forward.message.Status !== 3)
    ) {
      failedPtr ??= ptr;
      continue;
    }
    const forwardGroups = (forward.message.Answer ?? [])
      .filter(({ type }) => type === forwardRecordType)
      .map(({ data }) => parseAddress(data))
      .filter((value): value is readonly number[] => value !== null);
    const forwardAddresses = forwardGroups.map(formatAddress);
    const confirmed = isIpv4
      ? forwardAddresses.includes(normalizedAddress)
      : forwardGroups.some((value) => equalIpGroups(value, sourceGroups));
    if (confirmed) {
      return {
        address: normalizedAddress,
        state: "confirmed",
        ptr,
        forwardAddresses,
        platform: classifyHostnameShape(ptr),
        failure: null,
      };
    }
    firstMismatch ??= { ptr, forwardAddresses };
  }
  if (failedPtr !== undefined) {
    return lookupFailed(normalizedAddress, failedPtr, "Forward-confirmation lookup failed.");
  }
  if (firstMismatch !== undefined) {
    return forwardMismatch(normalizedAddress, firstMismatch.ptr, firstMismatch.forwardAddresses);
  }
  return missingPtr(normalizedAddress);
}

function lookupFailed(address: string, ptr: string | null, failure: string): ReverseDnsResult {
  return {
    address,
    state: "lookup-failed",
    ptr,
    forwardAddresses: [],
    platform: ptr === null ? null : classifyHostnameShape(ptr),
    failure,
  };
}

function missingPtr(address: string): ReverseDnsResult {
  return {
    address,
    state: "missing-ptr",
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
    state: "forward-mismatch",
    ptr,
    forwardAddresses,
    platform: classifyHostnameShape(ptr),
    failure: "PTR hostname did not resolve back to the source address.",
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
  if (tokens.some((token) => ["outbound", "relay", "mailout", "smtpout", "out"].includes(token))) {
    return "outbound-relay";
  }
  if (
    tokens.some((token) => ["mail", "smtp", "mta", "mx"].includes(token)) ||
    tokens.some((token) => /^(?:mail|smtp|mta|mx)\d+$/.test(token))
  ) {
    return "mail-transfer-agent";
  }
  const firstLabel = normalized.split(".")[0] ?? "";
  if (
    /^(?:ip|host|static|dynamic|cust)?[-_]?\d{1,3}(?:[-_]\d{1,3}){3}(?:[-_]|$)/.test(firstLabel)
  ) {
    return "address-derived-host";
  }
  return "unclassified";
}

function normalizeHostname(value: string): string | null {
  const hostname = value.toLowerCase().replace(/\.$/, "");
  if (
    hostname === "" ||
    hostname.length > 253 ||
    hostname
      .split(".")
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
