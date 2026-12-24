import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from "saxes";
import { guardedPublicHttpsFetch } from "../../../shared/outbound-url";
import type { Resolver } from "../../../shared/resolver";
import { logoDigest } from "./certificate-parser";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_LOGO_BYTES = 32 * 1024;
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

export interface LogoValidation {
  readonly ok: boolean;
  readonly sha256?: string;
  readonly issue: string | null;
  readonly size: number;
}

export async function fetchAndValidateLogo(
  url: URL,
  fetcher: typeof fetch,
  resolver?: Resolver,
): Promise<LogoValidation> {
  const result = await guardedPublicHttpsFetch(url, {
    fetcher,
    ...(resolver === undefined ? {} : { resolver }),
    timeoutMs: 10_000,
  });
  if (!result.ok) {
    return invalidLogo(
      result.reason === "disallowed-destination"
        ? "Logo destination is not an allowed public HTTPS address."
        : "Logo retrieval failed.",
      0,
    );
  }
  const { response } = result;
  if ((response.status >= 300 && response.status < 400) || !response.ok) {
    return invalidLogo("Logo retrieval returned a non-success status.", 0);
  }

  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/svg+xml") {
    return invalidLogo("Logo content type is not image/svg+xml.", 0);
  }

  let receivedBytes: Uint8Array | null;
  try {
    receivedBytes = await readBoundedBody(response, MAX_LOGO_BYTES);
  } catch {
    return invalidLogo("Logo response body could not be read.", 0);
  }
  if (receivedBytes === null) {
    return invalidLogo("Logo exceeds the 32 KiB uncompressed limit.", 0);
  }

  let bytes = receivedBytes;
  if (receivedBytes[0] === 0x1f && receivedBytes[1] === 0x8b) {
    try {
      const compressedBody = new Response(receivedBytes).body;
      if (compressedBody === null) {
        return invalidLogo("Compressed logo has no body.", 0);
      }
      const decompressed = compressedBody.pipeThrough(new DecompressionStream("gzip"));
      const uncompressed = await readBoundedBody(new Response(decompressed), MAX_LOGO_BYTES);
      if (uncompressed === null) {
        return invalidLogo("Logo exceeds the 32 KiB uncompressed limit.", 0);
      }
      bytes = uncompressed;
    } catch {
      return invalidLogo("Compressed logo is not a valid gzip stream.", 0);
    }
  }

  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return invalidLogo("Logo is not valid UTF-8.", bytes.byteLength);
  }

  const issue = validateSvgProfileSubset(source);
  return issue === null
    ? { ok: true, issue: null, size: bytes.byteLength, sha256: await logoDigest(bytes) }
    : invalidLogo(issue, bytes.byteLength);
}

export async function readBoundedBody(
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array | null> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maximumBytes)
  ) {
    return null;
  }
  if (response.body === null) {
    return new Uint8Array();
  }

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  while (!finished) {
    const result = await reader.read();
    if (result.done) {
      finished = true;
      continue;
    }
    const { value } = result;
    size += value.byteLength;
    if (size > maximumBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function validateSvgProfileSubset(source: string): string | null {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source)) {
    return "DOCTYPE and ENTITY declarations are forbidden.";
  }

  let issue: string | null = null;
  let depth = 0;
  let elements = 0;
  let rootCount = 0;
  let titleDepth: number | null = null;
  let titleCount = 0;
  let titleText = "";
  const parser = new SaxesParser({ xmlns: true });

  parser.on("doctype", () => {
    issue ??= "DOCTYPE declarations are forbidden.";
  });
  parser.on("processinginstruction", () => {
    issue ??= "Processing instructions are not permitted in a BIMI logo.";
  });
  parser.on("error", () => {
    issue ??= "Logo is not well-formed XML.";
  });
  parser.on("opentag", (tag: SaxesTagNS) => {
    depth += 1;
    elements += 1;
    if (depth > MAX_XML_DEPTH || elements > MAX_XML_ELEMENTS) {
      issue ??= "Logo XML exceeds structural limits.";
      return;
    }
    if (tag.uri !== SVG_NAMESPACE) {
      issue ??= "Logo contains an element outside the SVG namespace.";
      return;
    }
    if (DISALLOWED_ELEMENTS.has(tag.local)) {
      issue ??= `SVG element ${tag.local} is not permitted by the secure profile.`;
      return;
    }

    if (depth === 1) {
      rootCount += 1;
      if (
        tag.local !== "svg" ||
        attributeValue(tag, "version") !== "1.2" ||
        attributeValue(tag, "baseProfile") !== "tiny-ps"
      ) {
        issue ??= "Root svg must declare version 1.2 and baseProfile tiny-ps.";
      }
    }

    if (depth === 2 && tag.local === "title") {
      titleCount += 1;
      titleDepth = depth;
    }

    for (const attribute of Object.values(tag.attributes)) {
      validateAttribute(attribute, (message) => {
        issue ??= message;
      });
    }
  });
  parser.on("text", (text) => {
    if (titleDepth === depth) {
      titleText += text;
    }
  });
  parser.on("cdata", (text) => {
    if (titleDepth === depth) {
      titleText += text;
    }
  });
  parser.on("closetag", (tag: SaxesTagNS) => {
    if (titleDepth === depth && tag.local === "title") {
      titleDepth = null;
    }
    depth -= 1;
  });

  try {
    parser.write(source).close();
  } catch {
    issue ??= "Logo is not well-formed XML.";
  }

  if (rootCount === 0) {
    return "Logo has no SVG root element.";
  }
  if (titleCount !== 1 || titleText.trim().length === 0) {
    return "Logo must contain exactly one non-empty direct title element.";
  }
  return issue;
}

function attributeValue(tag: SaxesTagNS, localName: string): string | null {
  for (const attribute of Object.values(tag.attributes)) {
    if (attribute.local === localName && attribute.uri === "") {
      return attribute.value;
    }
  }
  return null;
}

function validateAttribute(attribute: SaxesAttributeNS, reject: (message: string) => void): void {
  if (attribute.uri === "http://www.w3.org/2000/xmlns/") {
    return;
  }
  const localName = attribute.local;
  const normalizedLocal = localName.toLowerCase();
  const value = attribute.value.trim();
  if (normalizedLocal.startsWith("on")) {
    reject("Event-handler attributes are not permitted in a BIMI logo.");
  }
  if (normalizedLocal === "style") {
    reject("Inline style attributes are not permitted in a BIMI logo.");
  }
  if (normalizedLocal === "base") {
    reject("Base URI attributes are not permitted in a BIMI logo.");
  }
  if (normalizedLocal === "href" || normalizedLocal === "src") {
    reject("Linked resources are not permitted in a BIMI logo.");
  }
  if (hasDisallowedSvgResourceValue(value)) {
    reject("External resources are not permitted in a BIMI logo.");
  }
  if (localName === "externalResourcesRequired" && value !== "false") {
    reject("externalResourcesRequired may only be false.");
  }
  if (localName === "focusable" && value !== "false") {
    reject("focusable may only be false.");
  }
  if (localName === "zoomAndPan" && value !== "disable") {
    reject("zoomAndPan may only be disable.");
  }
}

export function hasDisallowedSvgResourceValue(value: string): boolean {
  const candidates = [value, normalizeCssValue(value)];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (/^(?:\/\/|(?:https?|ftp|file|data|javascript|vbscript|blob):)/iu.test(trimmed)) {
      return true;
    }
    if (/(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(|@import\b/iu.test(candidate)) {
      return true;
    }
    const urlPattern = /url\s*\(/giu;
    for (const match of candidate.matchAll(urlPattern)) {
      const slice = candidate.slice(match.index);
      if (!/^url\(\s*#[A-Za-z_][A-Za-z0-9._:-]*\s*\)/iu.test(slice)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeCssValue(value: string): string {
  const decoded = value.replace(
    /\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|([^\r\n\f0-9a-fA-F]))/gu,
    (_full, hex: string | undefined, escaped: string | undefined) => {
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        if (
          codePoint === 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return "\uFFFD";
        }
        return String.fromCodePoint(codePoint);
      }
      return escaped ?? "";
    },
  );
  return decoded.replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, "");
}

function invalidLogo(issue: string, size: number): LogoValidation {
  return { ok: false, issue, size };
}
