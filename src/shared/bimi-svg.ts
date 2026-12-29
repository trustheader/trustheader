import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS } from "saxes";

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

/** Returns the first SVG Tiny P/S policy issue, or null for a logo this subset accepts. */
export function validateBimiSvg(bytes: Uint8Array): string | null {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return "Logo is not valid UTF-8.";
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(source)) {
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
    if (depth === 1) rootCount += 1;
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

    if (
      depth === 1 &&
      (tag.local !== "svg" ||
        attributeValue(tag, "version") !== "1.2" ||
        attributeValue(tag, "baseProfile") !== "tiny-ps")
    ) {
      issue ??= "Root svg must declare version 1.2 and baseProfile tiny-ps.";
    }

    if (depth === 2 && tag.local === "title") {
      titleCount += 1;
      titleDepth = depth;
    }
    for (const attribute of Object.values(tag.attributes)) {
      issue ??= svgAttributeIssue(attribute);
    }
  });
  const appendTitle = (text: string) => {
    if (titleDepth === depth) titleText += text;
  };
  parser.on("text", appendTitle);
  parser.on("cdata", appendTitle);
  parser.on("closetag", (tag: SaxesTagNS) => {
    if (titleDepth === depth && tag.local === "title") titleDepth = null;
    depth -= 1;
  });

  try {
    parser.write(source).close();
  } catch {
    issue ??= "Logo is not well-formed XML.";
  }

  if (rootCount !== 1) return "SVG must contain exactly one root element.";
  if (issue !== null) return issue;
  if (titleCount !== 1 || titleText.trim().length === 0) {
    return "Logo must contain exactly one non-empty direct title element.";
  }
  return null;
}

function attributeValue(tag: SaxesTagNS, localName: string): string | null {
  for (const attribute of Object.values(tag.attributes)) {
    if (attribute.local === localName && attribute.uri === "") {
      return attribute.value;
    }
  }
  return null;
}

function svgAttributeIssue(attribute: SaxesAttributeNS): string | null {
  if (attribute.uri === "http://www.w3.org/2000/xmlns/") return null;
  const localName = attribute.local;
  const normalizedLocal = localName.toLowerCase();
  const value = attribute.value.trim();
  if (normalizedLocal.startsWith("on")) {
    return "Event-handler attributes are not permitted in a BIMI logo.";
  }
  if (normalizedLocal === "style")
    return "Inline style attributes are not permitted in a BIMI logo.";
  if (normalizedLocal === "base") return "Base URI attributes are not permitted in a BIMI logo.";
  // Tiny P/S excludes SVG Tiny §14 navigation, not §5.6 graphical reuse.
  // A bare #id reference keeps that reuse within the same document.
  if (
    normalizedLocal === "src" ||
    (normalizedLocal === "href" && !/^#[A-Za-z_][A-Za-z0-9._:-]*$/u.test(value))
  ) {
    return "Linked resources are not permitted in a BIMI logo.";
  }
  if (hasDisallowedSvgResourceValue(value)) {
    return "External resources are not permitted in a BIMI logo.";
  }
  if (localName === "externalResourcesRequired" && value !== "false") {
    return "externalResourcesRequired may only be false.";
  }
  if (localName === "focusable" && value !== "false") return "focusable may only be false.";
  if (localName === "zoomAndPan" && value !== "disable") return "zoomAndPan may only be disable.";
  return null;
}

function hasDisallowedSvgResourceValue(value: string): boolean {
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
