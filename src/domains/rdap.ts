import type { PublicSuffixIndex } from "../assessment/checks/dmarc/public-suffix";
import { parseDomain } from "../shared/domain";
import { defaultFetch } from "../shared/fetcher";

/** IANA's authoritative DNS registration bootstrap. Never replace with a redirector. */
export const IANA_DNS_BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
export const RDAP_BOOTSTRAP_TTL_SECONDS = 86_400;
export const RDAP_LOOKUP_TTL_SECONDS = 3_600;
export const RDAP_MAX_RESPONSE_BYTES = 524_288;
export const RDAP_MAX_ATTEMPTS = 3;

export interface RdapTldOverride {
  readonly baseUrl: string;
  readonly reason: string;
  readonly verifiedOn: string;
}

/**
 * Reviewed authoritative bases for TLDs missing from IANA's DNS RDAP bootstrap.
 * These are fallback entries, not redirectors, and may never shadow an IANA service.
 */
export const RDAP_TLD_OVERRIDES: Readonly<Record<string, RdapTldOverride>> = Object.freeze({
  io: Object.freeze({
    baseUrl: "https://rdap.identitydigital.services/rdap/",
    reason: "The TLD is absent from the IANA DNS RDAP bootstrap registry.",
    verifiedOn: "2026-08-28",
  }),
});

/** The six transfer/update/delete prohibitions are the actionable lock signals. */
export const EPP_LOCK_CODES = new Set([
  "client delete prohibited",
  "client transfer prohibited",
  "client update prohibited",
  "server delete prohibited",
  "server transfer prohibited",
  "server update prohibited",
]);

export interface RdapCache {
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
}

export interface RegistrationState {
  /** Additive for callers with pre-registration-date test doubles. The live client always returns it. */
  readonly registeredAt?: string | null;
  readonly expiryAt: string | null;
  readonly lockCodes: readonly string[];
  readonly nameservers: readonly string[];
  readonly registrantHandle: string | null;
  readonly delegationSigned: boolean | null;
  readonly rdapUrl: string;
}

export interface RdapClient {
  lookup(domain: string): Promise<RegistrationState>;
  /**
   * Groups domains by the registry host that answers for them, in input order, so a
   * caller can look up different registries at once and keep each one serial. All the
   * domains share one group when the bootstrap is unavailable.
   */
  groupByRegistry(domains: readonly string[]): Promise<readonly (readonly string[])[]>;
}

/**
 * The authoritative bootstrap and reviewed overrides name no service for this
 * TLD. This is an outcome, rather than a retryable registry lookup failure.
 */
export class RdapNoServicePublishedError extends Error {
  constructor(readonly tld: string) {
    super("No RDAP service is published for this TLD");
    this.name = "RdapNoServicePublishedError";
  }
}

export type RdapResponseClass =
  "success" | "permanent" | "not-found" | "transient" | "unavailable" | "no-service";

/** Safe typed HTTP metadata; never retains a response body or request URL. */
export class RdapHttpError extends Error {
  readonly responseClass: "permanent" | "not-found" | "transient";
  constructor(readonly status: number) {
    super(`RDAP request failed with ${String(status)}`);
    this.name = "RdapHttpError";
    this.responseClass =
      status === 404 ? "not-found" : status === 429 || status >= 500 ? "transient" : "permanent";
  }
}

export interface RdapClientOptions {
  readonly loadPublicSuffixIndex?: () => Promise<PublicSuffixIndex>;
  readonly cache?: RdapCache;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

interface Bootstrap {
  readonly services: readonly (readonly [readonly string[], readonly string[]])[];
}

export function createRdapClient(options: RdapClientOptions = {}): RdapClient {
  const fetcher = options.fetch ?? defaultFetch;
  const now = options.now ?? (() => new Date());
  const sleep =
    options.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const hostCooldowns = new Map<string, number>();
  return {
    async groupByRegistry(domains) {
      if (domains.length < 2) return [domains];
      let bootstrap: Bootstrap;
      try {
        bootstrap = await loadBootstrap(fetcher, options.cache, now, sleep, hostCooldowns);
      } catch {
        return [domains];
      }
      const groups = new Map<string, string[]>();
      for (const domain of domains) {
        const baseUrl = registryBaseUrl(bootstrap, domain);
        const host = baseUrl === null ? "" : new URL(baseUrl).host;
        const group = groups.get(host);
        if (group === undefined) groups.set(host, [domain]);
        else group.push(domain);
      }
      return [...groups.values()];
    },
    async lookup(domain) {
      const monitored = parseDomain(domain);
      if (monitored === null) throw new Error("RDAP domain is invalid");
      let targetType:
        | "monitored-domain"
        | "registrable-apex"
        | "parent-registration"
        | "unresolved" =
        options.loadPublicSuffixIndex === undefined ? "monitored-domain" : "unresolved";
      let responseClass: RdapResponseClass = "unavailable";
      let httpStatus: number | null = null;
      const registrableTld = topLevelDomain(monitored);
      let lookupKind: "public-suffix" | "bootstrap" | "cache" | "registration" = "public-suffix";
      try {
        let normalized = monitored;
        if (options.loadPublicSuffixIndex !== undefined) {
          let index: PublicSuffixIndex;
          try {
            index = await boundedLoad(options.loadPublicSuffixIndex);
          } catch {
            throw new Error("Public suffix index is unavailable");
          }
          const apex = index.organisationalDomain(monitored);
          if (apex === null) throw new Error("RDAP domain has no registrable apex");
          normalized = apex;
          targetType = apex === monitored ? "registrable-apex" : "parent-registration";
        }
        lookupKind = "bootstrap";
        const bootstrap = await loadBootstrap(fetcher, options.cache, now, sleep, hostCooldowns);
        const baseUrl = registryBaseUrl(bootstrap, normalized);
        if (baseUrl === null) {
          const tld = topLevelDomain(normalized);
          if (tld === null) throw new Error("RDAP domain is invalid");
          throw new RdapNoServicePublishedError(tld);
        }
        const endpoint = new URL(`domain/${encodeURIComponent(normalized)}`, baseUrl).toString();
        const cacheKey = new Request(endpoint, { method: "GET" });
        lookupKind = "cache";
        const cached = await loadCachedState(options.cache, cacheKey, endpoint);
        if (cached !== null) {
          responseClass = "success";
          return cached;
        }
        lookupKind = "registration";
        const response = await fetchRdap(fetcher, endpoint, sleep, now, hostCooldowns);
        httpStatus = response.status;
        const state = parseRegistrationState(await boundedJson(response), endpoint);
        await cacheState(options.cache, cacheKey, state);
        responseClass = "success";
        httpStatus = response.status;
        return state;
      } catch (error) {
        if (error instanceof RdapHttpError) {
          responseClass = error.responseClass;
          httpStatus = error.status;
        } else if (error instanceof RdapNoServicePublishedError) {
          responseClass = "no-service";
        }
        throw error;
      } finally {
        console.log(
          JSON.stringify({
            event: "rdap-lookup",
            responseClass,
            targetType,
            httpStatus,
            registrableTld,
            lookupKind,
          }),
        );
      }
    },
  };
}

async function loadBootstrap(
  fetcher: typeof fetch,
  cache: RdapCache | undefined,
  now: () => Date,
  sleep: (milliseconds: number) => Promise<void>,
  hostCooldowns: Map<string, number>,
): Promise<Bootstrap> {
  const key = new Request(IANA_DNS_BOOTSTRAP_URL, { method: "GET" });
  const cached = await cacheMatch(cache, key);
  if (cached !== undefined) {
    try {
      return parseBootstrap(await boundedJson(cached));
    } catch {
      // A corrupt or stale cache entry must not make authoritative discovery unavailable.
    }
  }
  const response = await fetchRdap(fetcher, IANA_DNS_BOOTSTRAP_URL, sleep, now, hostCooldowns);
  const bootstrap = parseBootstrap(await boundedJson(response));
  await cachePut(
    cache,
    key,
    new Response(JSON.stringify(bootstrap), {
      headers: {
        "cache-control": `s-maxage=${String(RDAP_BOOTSTRAP_TTL_SECONDS)}`,
        "content-type": "application/json",
      },
    }),
  );
  return bootstrap;
}

async function fetchRdap(
  fetcher: typeof fetch,
  url: string,
  sleep: (milliseconds: number) => Promise<void>,
  now: () => Date,
  hostCooldowns: Map<string, number>,
): Promise<Response> {
  const host = new URL(url).host.toLowerCase();
  let failure: Error | null = null;
  for (let attempt = 0; attempt < RDAP_MAX_ATTEMPTS; attempt += 1) {
    const cooldownUntil = hostCooldowns.get(host) ?? 0;
    const pendingCooldownMs = cooldownUntil - now().getTime();
    if (pendingCooldownMs > 0) {
      hostCooldowns.delete(host);
      await sleep(pendingCooldownMs);
    }
    let response: Response;
    try {
      response = await fetcher(url, {
        headers: { accept: "application/rdap+json, application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      failure = new Error("RDAP network request failed");
      if (attempt + 1 < RDAP_MAX_ATTEMPTS) {
        await sleep(attempt === 0 ? 500 : 1_000);
      }
      continue;
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 429 && response.status < 500) {
      throw new RdapHttpError(response.status);
    }
    failure = new RdapHttpError(response.status);
    const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"), now());
    const waitMs = retryAfter ?? (attempt === 0 ? 500 : 1_000);
    // Record cooldown even on the final attempt so a back-to-back lookup to
    // the same rate-limited RDAP host pauses before sending another request.
    hostCooldowns.set(host, now().getTime() + waitMs);
    if (attempt + 1 < RDAP_MAX_ATTEMPTS) {
      await sleep(waitMs);
      // Clear cooldown already waited out for this attempt to avoid double-sleeping.
      if ((hostCooldowns.get(host) ?? 0) <= now().getTime() + waitMs) {
        hostCooldowns.delete(host);
      }
    }
  }
  throw failure ?? new Error("RDAP request failed");
}

async function boundedLoad(loader: () => Promise<PublicSuffixIndex>): Promise<PublicSuffixIndex> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loader(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Public suffix index is unavailable")), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function parseBootstrap(value: unknown): Bootstrap {
  if (!isRecord(value) || !Array.isArray(value.services))
    throw new Error("IANA bootstrap is invalid");
  const services: [string[], string[]][] = [];
  for (const service of value.services) {
    if (
      !Array.isArray(service) ||
      service.length !== 2 ||
      !Array.isArray(service[0]) ||
      !Array.isArray(service[1])
    )
      continue;
    const suffixes = service[0]
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.toLowerCase());
    const urls = service[1]
      .filter((item): item is string => typeof item === "string")
      .filter(isRdapBaseUrl);
    if (suffixes.length > 0 && urls.length > 0) services.push([suffixes, urls]);
  }
  if (services.length === 0) throw new Error("IANA bootstrap has no usable services");
  return { services };
}

function registryBaseUrl(bootstrap: Bootstrap, domain: string): string | null {
  return authoritativeBaseUrl(bootstrap, domain) ?? authoritativeOverrideBaseUrl(domain);
}

function authoritativeBaseUrl(bootstrap: Bootstrap, domain: string): string | null {
  const labels = domain.split(".");
  let match: readonly string[] | null = null;
  let length = -1;
  for (const [suffixes, urls] of bootstrap.services) {
    for (const suffix of suffixes) {
      const suffixLabels = suffix === "" ? [] : suffix.split(".");
      if (suffixLabels.length < length || suffixLabels.length > labels.length) continue;
      if (suffixLabels.length > 0 && labels.slice(-suffixLabels.length).join(".") !== suffix) {
        continue;
      }
      match = urls;
      length = suffixLabels.length;
    }
  }
  if (match === null) return null;
  return (
    [...match].sort(
      (left, right) => Number(right.startsWith("https://")) - Number(left.startsWith("https://")),
    )[0] ?? null
  );
}

function authoritativeOverrideBaseUrl(domain: string): string | null {
  const tld = topLevelDomain(domain);
  if (tld === null) return null;
  return RDAP_TLD_OVERRIDES[tld]?.baseUrl ?? null;
}

function topLevelDomain(domain: string): string | null {
  return domain.split(".").at(-1) ?? null;
}

function parseRegistrationState(value: unknown, rdapUrl: string): RegistrationState {
  if (!isRecord(value) || value.objectClassName !== "domain")
    throw new Error("RDAP domain response is invalid");
  const status = stringArray(value.status).map(normalizeStatus);
  const nameservers = array(value.nameservers)
    .map((item) =>
      isRecord(item) && typeof item.ldhName === "string"
        ? item.ldhName.toLowerCase().replace(/\.$/u, "")
        : null,
    )
    .filter((item): item is string => item !== null)
    .sort();
  const registrant = array(value.entities).find(
    (entity) =>
      isRecord(entity) && stringArray(entity.roles).map(normalizeStatus).includes("registrant"),
  );
  const secureDns = isRecord(value.secureDNS) ? value.secureDNS : null;
  return {
    registeredAt: registrationDate(value.events),
    expiryAt: expiryDate(value.events),
    lockCodes: status.filter((item) => EPP_LOCK_CODES.has(item)).sort(),
    nameservers,
    registrantHandle:
      isRecord(registrant) &&
      typeof registrant.handle === "string" &&
      registrant.handle.trim() !== ""
        ? registrant.handle
        : null,
    delegationSigned:
      secureDns !== null && typeof secureDns.delegationSigned === "boolean"
        ? secureDns.delegationSigned
        : null,
    rdapUrl,
  };
}

function registrationDate(value: unknown): string | null {
  for (const event of array(value)) {
    if (
      !isRecord(event) ||
      event.eventAction !== "registration" ||
      typeof event.eventDate !== "string"
    )
      continue;
    if (Number.isFinite(Date.parse(event.eventDate)))
      return new Date(event.eventDate).toISOString();
  }
  return null;
}

function expiryDate(value: unknown): string | null {
  for (const event of array(value)) {
    if (
      !isRecord(event) ||
      event.eventAction !== "expiration" ||
      typeof event.eventDate !== "string"
    )
      continue;
    if (Number.isFinite(Date.parse(event.eventDate)))
      return new Date(event.eventDate).toISOString();
  }
  return null;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`RDAP request failed with ${String(response.status)}`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > RDAP_MAX_RESPONSE_BYTES)
    throw new Error("RDAP response exceeds byte limit");
  if (response.body === null) throw new Error("RDAP response body is missing");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const read = await reader.read();
      if (read.done) break;
      size += read.value.byteLength;
      if (size > RDAP_MAX_RESPONSE_BYTES) throw new Error("RDAP response exceeds byte limit");
      chunks.push(read.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    ) as unknown;
  } catch {
    throw new Error("RDAP response is not valid JSON");
  }
}

async function loadCachedState(
  cache: RdapCache | undefined,
  key: Request,
  endpoint: string,
): Promise<RegistrationState | null> {
  const cached = await cacheMatch(cache, key);
  if (cached === undefined) return null;
  try {
    return parseCachedState(await boundedJson(cached), endpoint);
  } catch {
    // Cache is an availability optimisation, never the source of truth.
    return null;
  }
}

async function cacheState(
  cache: RdapCache | undefined,
  key: Request,
  state: RegistrationState,
): Promise<void> {
  await cachePut(
    cache,
    key,
    new Response(JSON.stringify(state), {
      headers: {
        "cache-control": `s-maxage=${String(RDAP_LOOKUP_TTL_SECONDS)}`,
        "content-type": "application/json",
      },
    }),
  );
}

async function cacheMatch(
  cache: RdapCache | undefined,
  key: Request,
): Promise<Response | undefined> {
  if (cache === undefined) return undefined;
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

async function cachePut(
  cache: RdapCache | undefined,
  key: Request,
  value: Response,
): Promise<void> {
  if (cache === undefined) return;
  try {
    await cache.put(key, value);
  } catch {
    // Cache failure must not block live authoritative RDAP.
  }
}

function parseCachedState(value: unknown, endpoint: string): RegistrationState {
  if (!isRecord(value)) throw new Error("RDAP cache entry is invalid");
  if (
    (value.registeredAt !== undefined &&
      value.registeredAt !== null &&
      typeof value.registeredAt !== "string") ||
    (value.expiryAt !== null && typeof value.expiryAt !== "string") ||
    !isStringArray(value.lockCodes) ||
    !isStringArray(value.nameservers) ||
    (value.registrantHandle !== null && typeof value.registrantHandle !== "string") ||
    (value.delegationSigned !== null && typeof value.delegationSigned !== "boolean")
  ) {
    throw new Error("RDAP cache entry is invalid");
  }
  const registeredAt =
    value.registeredAt === null || typeof value.registeredAt === "string"
      ? value.registeredAt
      : null;
  const expiryAt =
    value.expiryAt === null || typeof value.expiryAt === "string" ? value.expiryAt : null;
  const registrantHandle =
    value.registrantHandle === null || typeof value.registrantHandle === "string"
      ? value.registrantHandle
      : null;
  const delegationSigned =
    value.delegationSigned === null || typeof value.delegationSigned === "boolean"
      ? value.delegationSigned
      : null;
  return {
    registeredAt,
    expiryAt,
    lockCodes: stringArray(value.lockCodes)
      .map(normalizeStatus)
      .filter((item) => EPP_LOCK_CODES.has(item))
      .sort(),
    nameservers: stringArray(value.nameservers)
      .map((item) => item.toLowerCase().replace(/\.$/u, ""))
      .sort(),
    registrantHandle,
    delegationSigned,
    rdapUrl: endpoint,
  };
}

function isRdapBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && value.endsWith("/");
  } catch {
    return false;
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}
function stringArray(value: unknown): readonly string[] {
  return array(value).filter((item): item is string => typeof item === "string");
}
function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function normalizeStatus(value: string): string {
  return value
    .trim()
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .replace(/[\s-]+/gu, " ");
}
function retryAfterMilliseconds(value: string | null, now: Date): number | null {
  if (value === null) return null;
  if (/^[0-9]+$/u.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? Math.min(seconds * 1_000, 5_000) : null;
  }
  const retryAt = Date.parse(value);
  if (!Number.isFinite(retryAt)) return null;
  return Math.min(Math.max(retryAt - now.getTime(), 0), 5_000);
}
