import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from "saxes";

import { parseMarkCertificateChain } from "../../assessment/checks/bimi/certificate-parser";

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
export async function readBoundedUpload(
  request: Request,
  maximumBytes: number,
): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes))
    return null;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > maximumBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(part.value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function validateHostedBimiUpload(
  kind: HostedBimiAssetKind,
  request: Request,
  options: HostedBimiValidationOptions = {},
): Promise<HostedBimiAssetValidation> {
  const maximum =
    kind === "logo" ? HOSTED_BIMI_LOGO_LIMIT_BYTES : HOSTED_BIMI_CERTIFICATE_LIMIT_BYTES;
  const bytes = await readBoundedUpload(request, maximum);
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
  await input.assets.put(key, validation.bytes, {
    httpMetadata: {
      contentType: input.kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
    },
    customMetadata: { sha256: digest, kind: input.kind },
  });
  const record: HostedBimiAssetRecord =
    input.kind === "logo"
      ? { ...previous, logoKey: key, logoSha256: digest }
      : { ...previous, certificateKey: key, certificateSha256: digest };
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
  return new Response(input.request.method === "HEAD" ? null : object.body, {
    headers: {
      "cache-control": "public, max-age=300",
      "content-type":
        parsed.kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
      etag: object.httpEtag,
      "x-content-type-options": "nosniff",
    },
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
  const blocks = [
    ...source.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu),
  ].map((block) => block[0]);
  if (
    blocks.length === 0 ||
    blocks.length > 8 ||
    source.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu, "").trim() !==
      ""
  )
    return "Certificate chain must be bounded, PEM-only certificates.";
  const certificates = blocks.map((block) => parseMarkCertificateChain(block));
  if (certificates.some((certificate) => certificate === null))
    return "Certificate chain contains an unparseable certificate.";
  for (const certificate of certificates) {
    if (certificate === null) return "Certificate chain contains an unparseable certificate.";
    if (certificate.notBefore > now)
      return "Certificate chain contains a not-yet-valid certificate.";
    if (certificate.notAfter <= now) return "Certificate chain contains an expired certificate.";
  }
  for (let index = 0; index + 1 < certificates.length; index += 1) {
    const child = certificates[index];
    const issuer = certificates[index + 1];
    if (
      child === undefined ||
      issuer === undefined ||
      child === null ||
      issuer === null ||
      child.issuer !== issuer.subject
    )
      return "Certificate chain issuer and subject linkage is broken.";
  }
  const leaf = certificates[0];
  if (leaf === undefined || leaf === null) {
    return "Certificate chain contains an unparseable certificate.";
  }
  if (leaf.type === "unknown") {
    return "Leaf certificate is not a recognized VMC or CMC mark certificate.";
  }
  if (!leaf.hasBimiEku) {
    return "Leaf certificate is missing the BIMI Extended Key Usage OID (1.3.6.1.5.5.7.3.31).";
  }
  const leafDnsNames = certificateDnsSubjectAltNames(blocks[0] ?? "");
  if (leafDnsNames === null) return "Leaf certificate has a malformed DNS SAN extension.";
  if (!matchesSanDomain(leafDnsNames, domain)) {
    return `Leaf certificate DNS SAN does not match ${domain}.`;
  }
  return null;
}

function matchesSanDomain(sanNames: readonly string[], domain: string): boolean {
  for (const candidate of sanNames) {
    if (candidate === domain) return true;
    if (candidate.startsWith("*.")) {
      const parent = candidate.slice(2);
      if (domain.endsWith(`.${parent}`)) {
        const prefix = domain.slice(0, domain.length - parent.length - 1);
        if (prefix.length > 0 && !prefix.includes(".")) return true;
      }
    }
  }
  return false;
}

interface CertificateDerNode {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

function certificateDnsSubjectAltNames(pem: string): readonly string[] | null {
  try {
    const encoded = pem
      .replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s/gu, "")
      .trim();
    if (encoded === "" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const root = readCertificateDerNode(bytes, 0);
    if (root.tag !== 0x30 || root.end !== bytes.length) return null;
    const tbs = certificateDerChildren(bytes, root)[0];
    if (tbs?.tag !== 0x30) return null;
    const extensionWrappers = certificateDerChildren(bytes, tbs).filter(
      (field) => field.tag === 0xa3,
    );
    if (extensionWrappers.length !== 1) return [];
    const extensionSequence = certificateDerChildren(bytes, extensionWrappers[0] ?? root);
    if (extensionSequence.length !== 1 || extensionSequence[0]?.tag !== 0x30) return null;
    for (const extension of certificateDerChildren(bytes, extensionSequence[0])) {
      if (extension.tag !== 0x30) return null;
      const fields = certificateDerChildren(bytes, extension);
      const oid = fields[0];
      if (oid?.tag !== 0x06) return null;
      if (!isSubjectAltNameOid(bytes.subarray(oid.start, oid.end))) continue;
      const value = fields.at(-1);
      if (value?.tag !== 0x04) return null;
      const namesRoot = readCertificateDerNode(bytes, value.start);
      if (namesRoot.tag !== 0x30 || namesRoot.end !== value.end) return null;
      const names: string[] = [];
      for (const name of certificateDerChildren(bytes, namesRoot)) {
        if (name.tag !== 0x82) continue;
        const encodedName = bytes.subarray(name.start, name.end);
        if (!encodedName.every((byte) => byte <= 0x7f)) return null;
        const decodedName = new TextDecoder("ascii", { fatal: true, ignoreBOM: true })
          .decode(encodedName)
          .trim()
          .toLowerCase();
        if (decodedName.startsWith("*.")) {
          const parent = normalizeDomain(decodedName.slice(2));
          if (parent === null) return null;
          names.push(`*.${parent}`);
          continue;
        }
        const normalized = normalizeDomain(decodedName);
        if (normalized === null) return null;
        names.push(normalized);
      }
      return names;
    }
    return [];
  } catch {
    return null;
  }
}

function readCertificateDerNode(bytes: Uint8Array, offset: number): CertificateDerNode {
  const tag = bytes[offset];
  const firstLength = bytes[offset + 1];
  if (tag === undefined || firstLength === undefined || tag === 0) throw new Error("Invalid DER");
  let start = offset + 2;
  let length = firstLength;
  if ((firstLength & 0x80) !== 0) {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0 || lengthBytes > 4) throw new Error("Invalid DER length");
    length = 0;
    start += lengthBytes;
    for (let index = 0; index < lengthBytes; index += 1) {
      const byte = bytes[offset + 2 + index];
      if (byte === undefined) throw new Error("Truncated DER length");
      length = length * 256 + byte;
    }
  }
  const end = start + length;
  if (end > bytes.length || end < start) throw new Error("Truncated DER value");
  return { tag, start, end };
}

function certificateDerChildren(
  bytes: Uint8Array,
  parent: CertificateDerNode,
): CertificateDerNode[] {
  const nodes: CertificateDerNode[] = [];
  let offset = parent.start;
  while (offset < parent.end) {
    const node = readCertificateDerNode(bytes, offset);
    if (node.end > parent.end) throw new Error("DER child exceeds parent");
    nodes.push(node);
    offset = node.end;
  }
  if (offset !== parent.end) throw new Error("Malformed DER children");
  return nodes;
}

function isSubjectAltNameOid(bytes: Uint8Array): boolean {
  return bytes.length === 3 && bytes[0] === 0x55 && bytes[1] === 0x1d && bytes[2] === 0x11;
}

function validateSvgAttribute(
  attribute: SaxesAttributeNS,
  reject: (message: string) => void,
): void {
  if (attribute.uri === "http://www.w3.org/2000/xmlns/") return;
  const value = attribute.value.trim();
  if (/^on/iu.test(attribute.local))
    reject("Event-handler attributes are not permitted in SVG Tiny P/S.");
  if (
    (attribute.local === "href" && !/^#[A-Za-z_][A-Za-z0-9._:-]*$/u.test(value)) ||
    /url\(\s*(?!#)/iu.test(value) ||
    /^(?:https?:|data:|javascript:)/iu.test(value)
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
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = domain.split(".");
  return domain.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? domain
    : null;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
