import { defaultFetch } from "../../shared/fetcher";
import type { AbuseContactLookup } from "./types";

export const IANA_IPV4_RDAP_BOOTSTRAP_URL = "https://data.iana.org/rdap/ipv4.json";
export const IANA_IPV6_RDAP_BOOTSTRAP_URL = "https://data.iana.org/rdap/ipv6.json";
const maximumResponseBytes = 512 * 1024;

export function createRdapAbuseContactLookup(
  fetcher: typeof fetch = defaultFetch,
): AbuseContactLookup {
  return {
    async lookup(sourceIp) {
      const address = parseIp(sourceIp);
      if (address === null) throw new Error("RDAP source address is invalid");
      const bootstrapUrl =
        address.bits === 32 ? IANA_IPV4_RDAP_BOOTSTRAP_URL : IANA_IPV6_RDAP_BOOTSTRAP_URL;
      const bootstrap = await boundedJson(await fetcher(bootstrapUrl, requestInit()));
      const baseUrl = selectService(bootstrap, address);
      if (baseUrl === null) return null;
      const endpoint = new URL(`ip/${encodeURIComponent(sourceIp)}`, baseUrl).toString();
      const payload = await boundedJson(await fetcher(endpoint, requestInit()));
      const email = abuseEmail(payload);
      return email === null ? null : { email, rdapUrl: endpoint, role: "abuse" };
    },
  };
}

function requestInit(): RequestInit {
  return {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { accept: "application/rdap+json, application/json" },
  };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`RDAP request failed with ${String(response.status)}`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumResponseBytes) {
    throw new Error("RDAP response exceeds byte limit");
  }
  if (response.body === null) throw new Error("RDAP response body is unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumResponseBytes) {
        await reader.cancel("RDAP response exceeds byte limit");
        throw new Error("RDAP response exceeds byte limit");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function selectService(value: unknown, address: ParsedIp): string | null {
  if (!isRecord(value) || !Array.isArray(value.services)) {
    throw new Error("IANA RDAP bootstrap is invalid");
  }
  let selected: { readonly prefix: number; readonly url: string } | null = null;
  for (const service of value.services) {
    if (!Array.isArray(service) || !Array.isArray(service[0]) || !Array.isArray(service[1]))
      continue;
    const urls = service[1].filter((item): item is string => {
      if (typeof item !== "string") return false;
      const url = URL.parse(item);
      return (
        url !== null &&
        url.protocol === "https:" &&
        !url.port &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u.test(url.hostname) &&
        !url.hostname.endsWith(".localhost") &&
        !url.hostname.endsWith(".local")
      );
    });
    const url = [...urls].sort()[0];
    if (url === undefined) continue;
    for (const candidate of service[0]) {
      if (typeof candidate !== "string") continue;
      const range = parseCidr(candidate);
      if (range === null || range.bits !== address.bits || !contains(range, address)) continue;
      if (selected === null || range.prefix > selected.prefix) {
        selected = { prefix: range.prefix, url };
      }
    }
  }
  return selected?.url ?? null;
}

function abuseEmail(value: unknown): string | null {
  if (!isRecord(value)) return null;
  for (const entity of nestedEntities(value)) {
    if (
      !stringArray(entity.roles)
        .map((role) => role.toLowerCase())
        .includes("abuse")
    )
      continue;
    const card = entity.vcardArray;
    if (!Array.isArray(card) || card[0] !== "vcard" || !Array.isArray(card[1])) continue;
    for (const property of card[1]) {
      if (
        Array.isArray(property) &&
        property[0] === "email" &&
        typeof property[3] === "string" &&
        /^[^@\s]+@[^@\s]+$/u.test(property[3])
      ) {
        return property[3];
      }
    }
  }
  return null;
}

function nestedEntities(value: Record<string, unknown>): Record<string, unknown>[] {
  const output: Record<string, unknown>[] = [];
  const pending = Array.isArray(value.entities) ? [...value.entities].reverse() : [];
  while (pending.length > 0 && output.length < 128) {
    const candidate = pending.pop();
    if (!isRecord(candidate)) continue;
    output.push(candidate);
    if (Array.isArray(candidate.entities)) pending.push(...[...candidate.entities].reverse());
  }
  return output;
}

interface ParsedIp {
  readonly value: bigint;
  readonly bits: 32 | 128;
}

interface ParsedCidr extends ParsedIp {
  readonly prefix: number;
}

function parseCidr(value: string): ParsedCidr | null {
  const [addressText, prefixText, extra] = value.split("/");
  if (addressText === undefined || prefixText === undefined || extra !== undefined) return null;
  const address = parseIp(addressText);
  const prefix = Number(prefixText);
  if (address === null || !Number.isInteger(prefix) || prefix < 0 || prefix > address.bits)
    return null;
  return { ...address, prefix };
}

function contains(range: ParsedCidr, address: ParsedIp): boolean {
  const shift = BigInt(range.bits - range.prefix);
  return range.value >> shift === address.value >> shift;
}

function parseIp(value: string): ParsedIp | null {
  const ipv4 = parseIpv4(value);
  if (ipv4 !== null) return { value: ipv4, bits: 32 };
  const ipv6 = parseIpv6(value);
  return ipv6 === null ? null : { value: ipv6, bits: 128 };
}

function parseIpv4(value: string): bigint | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}

function parseIpv6(value: string): bigint | null {
  if (!/^[0-9a-f:]+$/iu.test(value)) return null;
  const halves = value.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : (halves[0]?.split(":") ?? []);
  const right = halves.length === 1 || halves[1] === "" ? [] : (halves[1]?.split(":") ?? []);
  const missing = halves.length === 1 ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
  return groups.reduce((result, group) => (result << 16n) | BigInt(`0x${group}`), 0n);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
