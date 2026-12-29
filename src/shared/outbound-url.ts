import { parseDomain } from "./domain";
import { parseIpv4, parseIpv6 } from "./ip";
import type { DohJsonMessage, Resolver } from "./resolver";

const PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
] as const;

export function isPublicIpAddress(value: string): boolean {
  const ipv4 = parseIpv4(value);
  if (ipv4 !== null) return isPublicIpv4(ipv4);
  const ipv6 = parseIpv6(value);
  if (ipv6 === null) return false;
  if (ipv6.slice(0, 5).every((part) => part === 0) && ipv6[5] === 0xffff) {
    return false;
  }
  const first = ipv6[0] ?? 0;
  const second = ipv6[1] ?? 0;
  if (
    ipv6.every((part) => part === 0) ||
    (ipv6.slice(0, 7).every((part) => part === 0) && ipv6[7] === 1)
  ) {
    return false;
  }
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) {
    return false;
  }
  if (first === 0x2001 && second === 0x0db8) return false;
  if (first === 0x2001 && second === 0x0002) return false;
  if (first === 0x2001 && second === 0) return false;
  if (first === 0x2001 && ((second & 0xfff0) === 0x0010 || (second & 0xfff0) === 0x0020)) {
    return false;
  }
  if (first === 0x2002) return false;
  if (first === 0x0100 && second === 0) return false;
  if (first === 0x3fff && (second & 0xf000) === 0) return false;
  return (first & 0xe000) === 0x2000;
}

/**
 * Parses and validates an outbound public HTTPS destination URL (scheme `https:`,
 * default or explicit port 443, no userinfo/credentials, no ASCII control
 * characters, and a multi-label non-internal hostname without IP literals).
 *
 * URL and hostname syntax checks complement, rather than replace, DNS
 * resolution validation and edge egress protections.
 */
export function parsePublicHttpsUrl(value: string | URL): URL | null {
  let url: URL;
  if (value instanceof URL) {
    url = value;
  } else {
    if (
      value === "" ||
      value.trim() !== value ||
      hasControlCharacter(value) ||
      hasAuthorityUserinfo(value)
    ) {
      return null;
    }
    try {
      url = new URL(value);
    } catch {
      return null;
    }
  }

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.port !== "" && url.port !== "443")
  ) {
    return null;
  }

  if (!isAllowedPublicHostname(url.hostname)) {
    return null;
  }

  return url;
}

export function isAllowedPublicHostname(value: string): boolean {
  const host = value.toLowerCase();
  if (
    host === "" ||
    host.endsWith(".") ||
    host.includes(":") ||
    host.includes("[") ||
    host.includes("]")
  ) {
    return false;
  }
  if (parseIpv4(host) !== null) return false;
  if (parseDomain(host, { minLabels: 2 }) !== host) return false;
  if (hasPrivateHostSuffix(host)) return false;
  const topLabel = host.split(".").at(-1);
  if (topLabel === undefined || /^(?:\d+|0x[0-9a-f]+)$/iu.test(topLabel)) {
    return false;
  }
  return true;
}

export async function resolvesOnlyToPublicAddresses(
  hostname: string,
  resolver: Resolver,
): Promise<boolean> {
  if (!isAllowedPublicHostname(hostname)) return false;

  let aResponse: Awaited<ReturnType<Resolver["query"]>>;
  let aaaaResponse: Awaited<ReturnType<Resolver["query"]>>;
  try {
    [aResponse, aaaaResponse] = await Promise.all([
      resolver.query(hostname, "A"),
      resolver.query(hostname, "AAAA"),
    ]);
  } catch {
    return false;
  }

  if (aResponse.transport !== "json" || aaaaResponse.transport !== "json") {
    return false;
  }

  if (!isAcceptableDnsStatus(aResponse.message) || !isAcceptableDnsStatus(aaaaResponse.message)) {
    return false;
  }

  if (
    hasDisallowedCnameTarget(aResponse.message) ||
    hasDisallowedCnameTarget(aaaaResponse.message)
  ) {
    return false;
  }

  const addresses = [
    ...extractRecordData(aResponse.message, 1),
    ...extractRecordData(aaaaResponse.message, 28),
  ];
  return addresses.length > 0 && addresses.every((address) => isPublicIpAddress(address));
}

export type GuardedFetchResult =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly reason: "disallowed-destination" | "network-error" };

/**
 * Fetches an external HTTPS resource with redirect rejection, optional timeout,
 * shared URL destination validation, and optional pre-flight DNS public-address
 * verification. These application-layer checks complement, rather than replace,
 * DNS and edge egress protections because the runtime performs its own lookup.
 */
export async function guardedPublicHttpsFetch(
  value: string | URL,
  options: {
    readonly fetcher: typeof fetch;
    readonly resolver?: Resolver;
    readonly headers?: HeadersInit;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<GuardedFetchResult> {
  const url = parsePublicHttpsUrl(value);
  if (url === null) {
    return { ok: false, reason: "disallowed-destination" };
  }
  if (
    options.resolver !== undefined &&
    !(await resolvesOnlyToPublicAddresses(url.hostname, options.resolver))
  ) {
    return { ok: false, reason: "disallowed-destination" };
  }

  const signal =
    options.signal ??
    (options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs));
  try {
    const response = await options.fetcher(url.href, {
      redirect: "manual",
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(signal === undefined ? {} : { signal }),
    });
    return { ok: true, response };
  } catch {
    return { ok: false, reason: "network-error" };
  }
}

function isAcceptableDnsStatus(message: DohJsonMessage): boolean {
  return message.Status === 0 || message.Status === 3;
}

function extractRecordData(message: DohJsonMessage, type: number): readonly string[] {
  return (message.Answer ?? [])
    .filter((record) => record.type === type)
    .map((record) => record.data.trim());
}

function hasDisallowedCnameTarget(message: DohJsonMessage): boolean {
  for (const target of extractRecordData(message, 5)) {
    const normalized = target.toLowerCase().replace(/\.$/u, "");
    const topLabel = normalized.split(".").at(-1);
    if (
      normalized === "" ||
      normalized.endsWith(".") ||
      !normalized.includes(".") ||
      normalized.includes(":") ||
      normalized.includes("[") ||
      normalized.includes("]") ||
      parseIpv4(normalized) !== null ||
      hasPrivateHostSuffix(normalized) ||
      topLabel === undefined ||
      /^(?:\d+|0x[0-9a-f]+)$/iu.test(topLabel)
    ) {
      return true;
    }
  }
  return false;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasAuthorityUserinfo(value: string): boolean {
  const schemeEnd = value.indexOf("://");
  if (schemeEnd < 0) return false;
  const authorityStart = schemeEnd + 3;
  const authorityEnd = value.slice(authorityStart).search(/[/?#\\]/u);
  const authority =
    authorityEnd < 0
      ? value.slice(authorityStart)
      : value.slice(authorityStart, authorityStart + authorityEnd);
  return authority.includes("@");
}

function hasPrivateHostSuffix(host: string): boolean {
  return PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isPublicIpv4(parts: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}
