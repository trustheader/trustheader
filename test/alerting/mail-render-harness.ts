import type { RenderedAlertEmail } from "../../src/alerting/email-templates";

/**
 * The deterministic mail profiles model the constraints that the email design
 * deliberately targets:
 *
 * - inline desktop clients retain inline declarations but may ignore a head
 *   stylesheet and responsive CSS;
 * - legacy table clients use HTML presentation attributes and MSO conditional
 *   tables for fixed 600px widths, ignore `max-width` and may ignore rounded
 *   corners;
 * - mobile responsive clients render the fluid card with `@media` narrow-screen
 *   padding/stacking and `@media (prefers-color-scheme: dark)` styles.
 *
 * This is a compatibility model, not a claim of pixel identity with a named
 * mail application. It is intentionally source-only so the proof is stable in
 * CI and does not require a human or an installed mail application.
 */
export const DESKTOP_MAIL_PROFILES = ["inline-desktop", "legacy-table-desktop"] as const;

export type DesktopMailProfile = (typeof DESKTOP_MAIL_PROFILES)[number];

export interface DesktopMailProfileRender {
  readonly name: DesktopMailProfile;
  readonly viewportWidth: number;
  readonly cardWidth: number | null;
  readonly cardFitsViewport: boolean;
  readonly tableCount: number;
  readonly linkCount: number;
  readonly visibleText: string;
  readonly issues: readonly string[];
}

export interface DesktopMailRender {
  readonly pass: boolean;
  readonly profiles: readonly DesktopMailProfileRender[];
}

export interface MobileMailRender {
  readonly pass: boolean;
  readonly viewportWidth: number;
  readonly cardWidth: number | null;
  readonly cardFitsViewport: boolean;
  readonly hasColorSchemeMeta: boolean;
  readonly hasDarkModeStyles: boolean;
  readonly hasMobileMediaRules: boolean;
  readonly visibleText: string;
  readonly issues: readonly string[];
}

const CONTRACT_CARD_WIDTH = 600;
const DEFAULT_VIEWPORT_WIDTH = 1024;
const DEFAULT_MOBILE_VIEWPORT_WIDTH = 375;
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** Render a notification through each documented desktop compatibility profile. */
export function renderDesktopMail(
  email: RenderedAlertEmail,
  viewportWidth = DEFAULT_VIEWPORT_WIDTH,
): DesktopMailRender {
  if (!Number.isSafeInteger(viewportWidth) || viewportWidth <= 0) {
    throw new Error("desktop mail viewport width must be a positive safe integer");
  }

  const document = parseHtml(email.html);
  const profiles = DESKTOP_MAIL_PROFILES.map((name) =>
    renderProfile(document, email, name, viewportWidth),
  );
  return {
    pass: profiles.every((profile) => profile.issues.length === 0),
    profiles,
  };
}

/** Render a notification through the narrow-screen mobile & dark-mode compatibility model. */
export function renderMobileMail(
  email: RenderedAlertEmail,
  viewportWidth = DEFAULT_MOBILE_VIEWPORT_WIDTH,
): MobileMailRender {
  if (!Number.isSafeInteger(viewportWidth) || viewportWidth <= 0) {
    throw new Error("mobile mail viewport width must be a positive safe integer");
  }

  const document = parseHtml(email.html);
  const base = renderProfile(document, email, "inline-desktop", viewportWidth);
  const issues = new Set<string>(base.issues);
  const nodes = descendants(document.root);
  const metaTags = nodes.filter((node) => node.tag === "meta");
  const hasColorScheme = metaTags.some(
    (node) =>
      node.attributes.get("name")?.toLowerCase() === "color-scheme" &&
      /\blight\b/iu.test(node.attributes.get("content") ?? "") &&
      /\bdark\b/iu.test(node.attributes.get("content") ?? ""),
  );
  const hasSupportedColorSchemes = metaTags.some(
    (node) =>
      node.attributes.get("name")?.toLowerCase() === "supported-color-schemes" &&
      /\blight\b/iu.test(node.attributes.get("content") ?? "") &&
      /\bdark\b/iu.test(node.attributes.get("content") ?? ""),
  );
  const hasColorSchemeMeta = hasColorScheme && hasSupportedColorSchemes;
  if (!hasColorSchemeMeta) issues.add("missing-color-scheme-meta");

  const styleCss = nodes
    .filter((node) => node.tag === "style")
    .map((node) => node.text)
    .join("\n");
  const hasDarkModeStyles =
    /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/iu.test(styleCss) &&
    styleCss.includes(".email-canvas") &&
    styleCss.includes(".email-card") &&
    styleCss.includes(".email-text");
  if (!hasDarkModeStyles) issues.add("missing-dark-mode-styles");

  const hasMobileMediaRules =
    /@media[^{]*\(\s*max-width\s*:\s*600px\s*\)/iu.test(styleCss) &&
    styleCss.includes(".email-section-pad");
  if (!hasMobileMediaRules) issues.add("missing-mobile-media-rules");

  const sortedIssues = [...issues].sort();
  return {
    pass: sortedIssues.length === 0,
    viewportWidth,
    cardWidth: base.cardWidth,
    cardFitsViewport: base.cardFitsViewport,
    hasColorSchemeMeta,
    hasDarkModeStyles,
    hasMobileMediaRules,
    visibleText: base.visibleText,
    issues: sortedIssues,
  };
}

interface MailNode {
  readonly tag: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: MailNode[];
  text: string;
}

interface ParsedDocument {
  readonly root: MailNode;
  readonly hasDoctype: boolean;
  readonly source: string;
}

function renderProfile(
  document: ParsedDocument,
  email: RenderedAlertEmail,
  name: DesktopMailProfile,
  viewportWidth: number,
): DesktopMailProfileRender {
  const issues = new Set<string>();
  const nodes = descendants(document.root);
  const msoDocuments =
    name === "legacy-table-desktop"
      ? extractMsoConditionalFragments(document.source).map(parseHtml)
      : [];
  const msoNodes = msoDocuments.flatMap((fragment) => descendants(fragment.root));
  const validationNodes = [...nodes, ...msoNodes];
  const tables = validationNodes.filter((node) => node.tag === "table");
  const links = nodes.filter(
    (node) => node.tag === "a" && usableActionHref(node.attributes.get("href")),
  );

  if (!document.hasDoctype) issues.add("missing-doctype");
  const html = nodes.find((node) => node.tag === "html");
  if (html?.attributes.get("lang") !== "en") issues.add("missing-language");
  if (tables.length === 0) issues.add("missing-table-layout");
  if (links.length < 2) issues.add("missing-action-links");
  if (email.text.trim() === "") issues.add("missing-plain-text-alternative");
  if (/<(?:[a-z]|\/)[^>]*>/iu.test(email.text)) {
    issues.add("plain-text-contains-markup");
  }

  for (const table of tables) {
    const attributes = table.attributes;
    if (attributes.get("role") !== "presentation") issues.add("table-missing-presentation-role");
    for (const required of ["cellpadding", "cellspacing", "border"]) {
      if (!attributes.has(required)) issues.add(`table-missing-${required}`);
    }

    const declaredWidth = htmlLength(attributes.get("width"));
    const styledWidth = cssLength(parseStyle(attributes.get("style")).get("width"));
    if (declaredWidth !== null && declaredWidth > CONTRACT_CARD_WIDTH) {
      issues.add("table-width-exceeds-contract");
    }
    if (styledWidth !== null && styledWidth > CONTRACT_CARD_WIDTH) {
      issues.add("table-width-exceeds-contract");
    }
  }

  const styleCss = nodes
    .filter((node) => node.tag === "style")
    .map((node) => node.text)
    .join("\n");
  const unsafeMarkup =
    validationNodes.some((node) => {
      if (new Set(["img", "iframe", "object", "embed", "video", "audio", "script"]).has(node.tag)) {
        return true;
      }
      if (
        node.tag === "link" &&
        /\bstylesheet\b/iu.test(node.attributes.get("rel") ?? "") &&
        (node.attributes.get("href")?.trim() ?? "") !== ""
      ) {
        return true;
      }
      return (
        node.attributes.has("src") ||
        node.attributes.has("background") ||
        hasRemoteCss(node.attributes.get("style"))
      );
    }) ||
    hasRemoteCss(styleCss) ||
    /@import\b/iu.test(styleCss);
  if (unsafeMarkup) issues.add("remote-resource");

  if (
    validationNodes.some((node) => {
      const style = node.attributes.get("style") ?? "";
      return hasBrowserOnlyLayout(style);
    }) ||
    hasBrowserOnlyCss(styleCss)
  ) {
    issues.add("unsupported-layout");
  }

  const body = nodes.find((node) => node.tag === "body");
  if (parseStyle(body?.attributes.get("style")).get("background-color") === undefined) {
    issues.add("missing-inline-light-styles");
  }

  const msoTables = msoNodes.filter((node) => node.tag === "table");
  const card = findCard(tables);
  const cardWidth = card === null ? null : effectiveCardWidth(card, name, viewportWidth, msoTables);
  if (card === null) {
    issues.add("missing-card-width");
  } else {
    const declaredWidth = htmlLength(card.attributes.get("width"));
    const declaredPercent = htmlPercent(card.attributes.get("width"));
    const style = parseStyle(card.attributes.get("style"));
    const styledWidth = cssLength(style.get("width"));
    const styledPercent = cssPercent(style.get("width"));
    const maxWidth = cssLength(style.get("max-width"));
    const validPixelCard =
      declaredWidth === CONTRACT_CARD_WIDTH && styledWidth === CONTRACT_CARD_WIDTH;
    const validFluidCard = declaredPercent === 100 && styledPercent === 100;
    if (!validPixelCard && !validFluidCard) {
      issues.add("card-width-exceeds-contract");
    }
    if (maxWidth !== CONTRACT_CARD_WIDTH) issues.add("missing-card-max-width");
    if (cardWidth !== null && cardWidth > CONTRACT_CARD_WIDTH) {
      issues.add("card-width-exceeds-contract");
    }
    if (cardWidth !== null && cardWidth > viewportWidth) issues.add("card-overflows-viewport");
    if (
      name === "legacy-table-desktop" &&
      validFluidCard &&
      findMsoWrapperWidth(msoTables) === null
    ) {
      issues.add("missing-legacy-table-fallback");
    }
  }

  if (
    name === "legacy-table-desktop" &&
    !msoDocuments.some((fragment) =>
      /border-collapse\s*:\s*collapse/iu.test(documentText(fragment.root)),
    )
  ) {
    issues.add("missing-legacy-table-fallback");
  }

  return {
    name,
    viewportWidth,
    cardWidth,
    cardFitsViewport: cardWidth !== null && cardWidth <= viewportWidth,
    tableCount: tables.length,
    linkCount: links.length,
    visibleText: visibleText(document.root),
    issues: [...issues].sort(),
  };
}

function extractMsoConditionalFragments(source: string): string[] {
  return [...source.matchAll(/<!--\[if\s+mso\]>([\s\S]*?)<!\[endif\]-->/giu)].map(
    (match) => match[1] ?? "",
  );
}

function findCard(tables: readonly MailNode[]): MailNode | null {
  return (
    tables.find((table) => {
      const style = parseStyle(table.attributes.get("style"));
      return (
        style.get("background-color")?.toLowerCase() === "#ffffff" &&
        (table.attributes.has("width") || style.has("width"))
      );
    }) ?? null
  );
}

function findMsoWrapperWidth(msoTables: readonly MailNode[]): number | null {
  for (const table of msoTables) {
    const width =
      htmlLength(table.attributes.get("width")) ??
      cssLength(parseStyle(table.attributes.get("style")).get("width"));
    if (width !== null) return width;
  }
  return null;
}

function effectiveCardWidth(
  card: MailNode,
  profile: DesktopMailProfile,
  viewportWidth: number,
  msoTables: readonly MailNode[],
): number | null {
  const style = parseStyle(card.attributes.get("style"));
  const presentationWidth = htmlLength(card.attributes.get("width"));
  const presentationPercent = htmlPercent(card.attributes.get("width"));
  const inlineWidth = cssLength(style.get("width"));
  const inlinePercent = cssPercent(style.get("width"));
  const maxWidth = cssLength(style.get("max-width"));
  if (profile === "legacy-table-desktop") {
    if (presentationWidth !== null) return presentationWidth;
    if (presentationPercent !== null) {
      return (
        findMsoWrapperWidth(msoTables) ?? Math.round((viewportWidth * presentationPercent) / 100)
      );
    }
    return inlineWidth;
  }
  const declared =
    inlineWidth ??
    (inlinePercent !== null ? Math.round((viewportWidth * inlinePercent) / 100) : null) ??
    presentationWidth ??
    (presentationPercent !== null ? Math.round((viewportWidth * presentationPercent) / 100) : null);
  if (declared === null) return null;
  return Math.min(declared, maxWidth ?? declared);
}

function parseHtml(html: string): ParsedDocument {
  const root: MailNode = { tag: "#root", attributes: new Map(), children: [], text: "" };
  const stack: MailNode[] = [root];
  const tokenPattern = /<!--[\s\S]*?-->|<![^>]*>|<\/?([a-z][a-z0-9:-]*)([^>]*)>/giu;
  let cursor = 0;
  let hasDoctype = false;

  for (const match of html.matchAll(tokenPattern)) {
    const token = match[0] ?? "";
    const start = match.index ?? 0;
    const currentBeforeToken = stack.at(-1);
    if (currentBeforeToken !== undefined) {
      appendText(currentBeforeToken, html.slice(cursor, start));
    }
    cursor = start + token.length;

    if (token.startsWith("<!--")) continue;
    if (/^<!doctype\b/iu.test(token)) {
      hasDoctype = true;
      continue;
    }
    const tag = match[1]?.toLowerCase();
    if (tag === undefined) continue;
    if (token.startsWith("</")) {
      while (stack.length > 1 && stack.at(-1)?.tag !== tag) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }

    const node: MailNode = {
      tag,
      attributes: parseAttributes(match[2] ?? ""),
      children: [],
      text: "",
    };
    const currentForNode = stack.at(-1);
    if (currentForNode === undefined) throw new Error("mail HTML parser lost its root");
    currentForNode.children.push(node);
    if (!VOID_ELEMENTS.has(tag) && !/\/\s*>$/u.test(token)) stack.push(node);
  }

  const current = stack.at(-1);
  if (current !== undefined) appendText(current, html.slice(cursor));
  return { root, hasDoctype, source: html };
}

function parseAttributes(source: string): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of source.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    if (name === undefined) continue;
    attributes.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function appendText(node: MailNode, value: string): void {
  if (value !== "") node.text += value;
}

function descendants(root: MailNode): MailNode[] {
  const output: MailNode[] = [];
  const visit = (node: MailNode): void => {
    if (node.tag !== "#root") output.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return output;
}

function documentText(root: MailNode): string {
  return descendants(root)
    .map((node) => `${node.text}${node.attributes.get("style") ?? ""}`)
    .join(" ");
}

function visibleText(root: MailNode): string {
  const collect = (node: MailNode): string => {
    if (node.tag === "style" || node.tag === "title") return "";
    if (node.tag !== "#root" && isHidden(node)) return "";
    return `${node.text} ${node.children.map(collect).join(" ")}`;
  };
  return decodeHtmlEntities(collect(root)).replace(/\s+/gu, " ").trim();
}

function isHidden(node: MailNode): boolean {
  const style = parseStyle(node.attributes.get("style"));
  return (
    style.get("display")?.toLowerCase() === "none" ||
    style.get("mso-hide")?.toLowerCase() === "all" ||
    style.get("max-height") === "0"
  );
}

function parseStyle(value: string | undefined): ReadonlyMap<string, string> {
  const declarations = new Map<string, string>();
  for (const declaration of (value ?? "").split(";")) {
    const separator = declaration.indexOf(":");
    if (separator < 1) continue;
    declarations.set(
      declaration.slice(0, separator).trim().toLowerCase(),
      declaration.slice(separator + 1).trim(),
    );
  }
  return declarations;
}

function htmlLength(value: string | undefined): number | null {
  if (value === undefined || !/^\d+(?:\.\d+)?$/u.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function htmlPercent(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(\d+(?:\.\d+)?)%$/u.exec(value.trim());
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function cssLength(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(\d+(?:\.\d+)?)px$/iu.exec(value.trim());
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function cssPercent(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(\d+(?:\.\d+)?)%$/iu.exec(value.trim());
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function hasRemoteCss(value: string | undefined): boolean {
  return /(?:\b(?:src|background)\s*=|\burl\s*\()/iu.test(value ?? "");
}

function usableActionHref(value: string | undefined): boolean {
  const candidate = value?.trim() ?? "";
  if (candidate === "" || candidate.startsWith("#") || candidate.startsWith("//")) return false;
  if (candidate.includes("\\")) return false;
  try {
    const parsed = candidate.startsWith("/")
      ? new URL(candidate, "https://trustheader.invalid")
      : new URL(candidate);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

function hasBrowserOnlyLayout(value: string): boolean {
  return /(?:display\s*:\s*(?:flex|grid)|position\s*:\s*(?:absolute|fixed|sticky)|float\s*:|@media\b|var\s*\()/iu.test(
    value,
  );
}

function hasBrowserOnlyCss(value: string): boolean {
  return /(?:display\s*:\s*(?:flex|grid)|position\s*:\s*(?:absolute|fixed|sticky)|float\s*:|var\s*\()/iu.test(
    value,
  );
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll(/&#x([\da-f]+);/giu, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replaceAll(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replaceAll("&rarr;", "→")
    .replaceAll("&mdash;", "—")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
