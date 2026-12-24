import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from "saxes";

import {
  markIssue,
  parseMarkCertificateChain,
} from "../../assessment/checks/bimi/certificate-parser";
import { hasDisallowedSvgResourceValue } from "../../assessment/checks/bimi/media";
import { readBoundedBytes } from "../../shared/bounded-response";
import { parseDomain } from "../../shared/domain";

export const HOSTED_BIMI_LOGO_LIMIT_BYTES = 32 * 1024;
export const HOSTED_BIMI_CERTIFICATE_LIMIT_BYTES = 256 * 1024;
export const HOSTED_BIMI_LOGO_PATH = "/bimi/";

export type HostedBimiAssetKind = "logo" | "certificate";

export interface HostedBimiAssetValidation {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly bytes: Uint8Array | null;
}

export interface HostedBimiValidationOptions {
  /** Required for certificate admission so the leaf DNS SAN can be matched. */
  readonly domain?: string;
  readonly now?: number;
}

export interface HostedBimiObjectBucket {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
    options?: R2PutOptions,
  ): Promise<R2Object>;
  get(key: string): Promise<R2ObjectBody | null>;
}

export interface HostedBimiAssetRecord {
  readonly tenantId: string;
  readonly domain: string;
  readonly logoKey: string | null;
  readonly certificateKey: string | null;
  readonly logoSha256: string | null;
  readonly certificateExpiresAt?: string | null;
  readonly certificateSha256: string | null;
}

export interface HostedBimiRepository {
  /** Returns only an active domain belonging to this tenant. */
  find(tenantId: string, domain: string): Promise<HostedBimiAssetRecord | null>;
  /** Returns only an unambiguous active domain. Public callers never supply a tenant. */
  findPublic(domain: string): Promise<HostedBimiAssetRecord | null>;
  save(input: HostedBimiAssetRecord): Promise<void>;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_XML_DEPTH = 64;
const MAX_XML_ELEMENTS = 2_048;
const DISALLOWED_ELEMENTS = new Set([
  "a",
  "animate",
  "animateColor",
  "animateMotion",
  "animateTransform",
  "audio",
  "discard",
  "foreignObject",
  "handler",
  "image",
  "mpath",
  "script",
  "set",
  "style",
  "switch",
  "video",
]);

/** Reads a hostile request incrementally; callers never pass an unbounded body to R2 or a parser. */
async function readBoundedUpload(
  request: Request,
  maximumBytes: number,
): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes))
    return null;
  if (request.body === null) return new Uint8Array();
  return readBoundedBytes(request.body as ReadableStream<Uint8Array>, maximumBytes);
}

export async function validateHostedBimiUpload(
  kind: HostedBimiAssetKind,
  request: Request,
  options: HostedBimiValidationOptions = {},
): Promise<HostedBimiAssetValidation> {
  const maximum =
    kind === "logo" ? HOSTED_BIMI_LOGO_LIMIT_BYTES : HOSTED_BIMI_CERTIFICATE_LIMIT_BYTES;
  let bytes: Uint8Array | null;
  try {
    bytes = await readBoundedUpload(request, maximum);
  } catch {
    return { ok: false, reason: "The upload stopped before it was complete.", bytes: null };
  }
  if (bytes === null)
    return { ok: false, reason: `Asset exceeds the ${String(maximum)} byte limit.`, bytes: null };
  const reason =
    kind === "logo"
      ? validateBimiSvg(bytes)
      : validateMarkCertificateChain(bytes, options.domain, options.now ?? Date.now());
  return reason === null ? { ok: true, reason: null, bytes } : { ok: false, reason, bytes: null };
}

export async function storeHostedBimiAsset(input: {
  readonly tenantId: string;
  readonly domain: string;
  readonly kind: HostedBimiAssetKind;
  readonly request: Request;
  readonly assets: HostedBimiObjectBucket;
  readonly repository: HostedBimiRepository;
}): Promise<
  | { readonly ok: true; readonly record: HostedBimiAssetRecord }
  | { readonly ok: false; readonly reason: string }
> {
  const domain = normalizeDomain(input.domain);
  if (domain === null) return { ok: false, reason: "Domain is invalid." };
  const previous = await input.repository.find(input.tenantId, domain);
  if (previous === null) return { ok: false, reason: "Domain was not found." };
  const validation = await validateHostedBimiUpload(input.kind, input.request, { domain });
  if (!validation.ok || validation.bytes === null)
    return { ok: false, reason: validation.reason ?? "Asset is invalid." };
  const key = hostedBimiObjectKey(input.tenantId, domain, input.kind);
  const digest = await sha256(validation.bytes);

  let certificateExpiresAt = null;
  if (input.kind === "certificate") {
    const leaf = parseMarkCertificateChain(new TextDecoder().decode(validation.bytes));
    if (!previous.logoSha256 || leaf?.logoSha256 !== previous.logoSha256)
      return { ok: false, reason: "Upload the matching SVG before its certificate." };
    certificateExpiresAt = new Date(leaf.notAfter).toISOString();
  }
  await input.assets.put(key, validation.bytes, {
    httpMetadata: {
      contentType: input.kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
    },
    customMetadata: { sha256: digest, kind: input.kind },
  });
  const record: HostedBimiAssetRecord =
    input.kind === "logo"
      ? {
          ...previous,
          logoKey: key,
          logoSha256: digest,
          ...(previous.logoSha256 === digest
            ? {}
            : { certificateKey: null, certificateSha256: null, certificateExpiresAt: null }),
        }
      : { ...previous, certificateKey: key, certificateExpiresAt, certificateSha256: digest };
  await input.repository.save(record);
  return { ok: true, record };
}

export function hostedBimiObjectKey(
  tenantId: string,
  domain: string,
  kind: HostedBimiAssetKind,
): string {
  return `hosted-bimi/${encodeURIComponent(tenantId)}/${domain}/${kind === "logo" ? "logo.svg" : "certificate.pem"}`;
}

export function publicHostedBimiPath(domain: string, kind: HostedBimiAssetKind): string {
  const normalized = normalizeDomain(domain);
  if (normalized === null) throw new Error("Domain is invalid.");
  return `${HOSTED_BIMI_LOGO_PATH}${normalized}/${kind === "logo" ? "logo.svg" : "certificate.pem"}`;
}

export function hostedBimiDnsRecord(
  publicBaseUrl: string,
  domain: string,
  options: { readonly includeCertificate?: boolean } = {},
): string {
  const base = new URL(publicBaseUrl);
  if (base.protocol !== "https:" || base.username !== "" || base.password !== "") {
    throw new Error("Public asset base URL must be an HTTPS origin.");
  }
  const logo = new URL(publicHostedBimiPath(domain, "logo"), base).href;
  if (options.includeCertificate === false) {
    return `v=BIMI1; l=${logo}; a=`;
  }
  const certificate = new URL(publicHostedBimiPath(domain, "certificate"), base).href;
  return `v=BIMI1; l=${logo}; a=${certificate}`;
}

export async function serveHostedBimiAsset(input: {
  readonly request: Request;
  readonly assets: HostedBimiObjectBucket;
  readonly repository: HostedBimiRepository;
}): Promise<Response | null> {
  const parsed = parsePublicAssetPath(new URL(input.request.url).pathname);
  if (parsed === null) return null;
  if (input.request.method !== "GET" && input.request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const record = await input.repository.findPublic(parsed.domain);
  if (record === null) return new Response(null, { status: 404 });
  const key = parsed.kind === "logo" ? record.logoKey : record.certificateKey;
  if (key === null || record.logoKey === null) return new Response(null, { status: 404 });
  const object = await input.assets.get(key);
  if (object === null) return new Response(null, { status: 404 });
  const headers: Record<string, string> = {
    "cache-control": "public, max-age=300",
    "content-type": parsed.kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
    etag: object.httpEtag,
    "x-content-type-options": "nosniff",
  };
  if (parsed.kind === "logo") {
    headers["content-security-policy"] =
      "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox";
  }
  return new Response(input.request.method === "HEAD" ? null : object.body, {
    headers,
  });
}

function parsePublicAssetPath(
  pathname: string,
): { readonly domain: string; readonly kind: HostedBimiAssetKind } | null {
  const match = /^\/bimi\/([^/]+)\/(logo\.svg|certificate\.pem)$/u.exec(pathname);
  if (match === null) return null;
  const domain = normalizeDomain(match[1] ?? "");
  if (domain === null) return null;
  return { domain, kind: match[2] === "logo.svg" ? "logo" : "certificate" };
}

function validateBimiSvg(bytes: Uint8Array): string | null {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return "SVG is not valid UTF-8.";
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(source))
    return "DOCTYPE and ENTITY declarations are forbidden.";
  let issue: string | null = null;
  let depth = 0;
  let elements = 0;
  let rootCount = 0;
  let titleCount = 0;
  let titleDepth: number | null = null;
  let title = "";
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    issue ??= "DOCTYPE declarations are forbidden.";
  });
  parser.on("processinginstruction", () => {
    issue ??= "Processing instructions are not permitted.";
  });
  parser.on("error", () => {
    issue ??= "SVG is not well-formed XML.";
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
    depth += 1;
    elements += 1;
    if (depth > MAX_XML_DEPTH || elements > MAX_XML_ELEMENTS) {
      issue ??= "SVG exceeds structural limits.";
      return;
    }
    if (tag.uri !== SVG_NAMESPACE) {
      issue ??= "SVG contains an element outside the SVG namespace.";
      return;
    }
    if (DISALLOWED_ELEMENTS.has(tag.local)) {
      issue ??= `SVG element ${tag.local} is not permitted by SVG Tiny P/S.`;
      return;
    }
    if (depth === 1) {
      rootCount += 1;
      if (
        tag.local !== "svg" ||
        attribute(tag, "version") !== "1.2" ||
        attribute(tag, "baseProfile") !== "tiny-ps"
      )
        issue ??= "Root svg must declare version 1.2 and baseProfile tiny-ps.";
    }
    if (depth === 2 && tag.local === "title") {
      titleCount += 1;
      titleDepth = depth;
    }
    for (const item of Object.values(tag.attributes))
      validateSvgAttribute(item, (message) => {
        issue ??= message;
      });
  });
  parser.on("text", (value) => {
    if (titleDepth === depth) title += value;
  });
  parser.on("cdata", (value) => {
    if (titleDepth === depth) title += value;
  });
  parser.on("closetag", (tag: SaxesTagNS) => {
    if (titleDepth === depth && tag.local === "title") titleDepth = null;
    depth -= 1;
  });
  try {
    parser.write(source).close();
  } catch {
    issue ??= "SVG is not well-formed XML.";
  }
  if (rootCount !== 1) return "SVG must contain exactly one root element.";
  if (titleCount !== 1 || title.trim() === "")
    return "SVG must contain exactly one non-empty direct title element.";
  return issue;
}

function validateMarkCertificateChain(
  bytes: Uint8Array,
  domainValue: string | undefined,
  now: number,
): string | null {
  const domain = domainValue === undefined ? null : normalizeDomain(domainValue);
  if (domain === null) return "Certificate validation requires a valid domain.";
  if (!Number.isFinite(now)) return "Certificate validation time is invalid.";
  if (bytes.length === 0 || !bytes.every((byte) => byte <= 0x7f))
    return "Certificate chain must be non-empty ASCII PEM.";
  const source = new TextDecoder("ascii", { fatal: true, ignoreBOM: true }).decode(bytes);
  const leaf = parseMarkCertificateChain(source);
  if (!leaf) return "Certificate chain is invalid or issuer linkage is broken.";
  if (leaf.notBefore > now) return "Certificate chain contains a not-yet-valid certificate.";
  if (leaf.notAfter <= now) return "Certificate chain contains an expired certificate.";
  return markIssue(leaf, domain);
}
function validateSvgAttribute(
  attribute: SaxesAttributeNS,
  reject: (message: string) => void,
): void {
  if (attribute.uri === "http://www.w3.org/2000/xmlns/") return;
  const local = attribute.local.toLowerCase();
  const value = attribute.value.trim();
  if (local.startsWith("on")) reject("Event-handler attributes are not permitted in SVG Tiny P/S.");
  if (local === "style") reject("Inline style attributes are not permitted in SVG Tiny P/S.");
  if (local === "base") reject("Base URI attributes are not permitted in SVG Tiny P/S.");
  if (
    local === "src" ||
    (local === "href" && !/^#[A-Za-z_][A-Za-z0-9._:-]*$/u.test(value)) ||
    hasDisallowedSvgResourceValue(value)
  )
    reject("External resources are not permitted in SVG Tiny P/S.");
  if (attribute.local === "externalResourcesRequired" && value !== "false")
    reject("externalResourcesRequired may only be false.");
}

function attribute(tag: SaxesTagNS, name: string): string | null {
  return (
    Object.values(tag.attributes).find((item) => item.local === name && item.uri === "")?.value ??
    null
  );
}

export function normalizeDomain(value: string): string | null {
  return parseDomain(value, { minLabels: 2 });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
