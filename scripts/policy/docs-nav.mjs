/* global console */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function tomlStrings(source) {
  return [...source.matchAll(/"((?:\\.|[^"\\])*)"/gu)].map((match) => JSON.parse(`"${match[1]}"`));
}

function matchesGlob(relativePath, pattern) {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        expression += ".*";
        index += 1;
      } else {
        expression += "[^/]*";
      }
    } else {
      expression += character.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
    }
  }
  return new RegExp(`${expression}$`, "u").test(relativePath);
}

function isSafeRelativePath(candidate) {
  return (
    typeof candidate === "string" &&
    !path.posix.isAbsolute(candidate) &&
    !path.win32.isAbsolute(candidate) &&
    path.posix.normalize(candidate) === candidate &&
    candidate !== ".." &&
    !candidate.startsWith("../")
  );
}

function manifestEntries(source) {
  const excludeMatch = /^exclude\s*=\s*\[([\s\S]*?)\]/mu.exec(source);
  const excludes = excludeMatch ? tomlStrings(excludeMatch[1]) : [];
  const navigation = source
    .split(/^\[\[site\.nav\]\]\s*$/mu)
    .slice(1)
    .flatMap((block) =>
      [...block.matchAll(/=\s*"((?:\\.|[^"\\])*)"/gu)]
        .map((match) => JSON.parse(`"${match[1]}"`))
        .filter((value) => value.endsWith(".md")),
    );
  return { excludes, navigation };
}

async function isFile(candidate) {
  try {
    return (await stat(candidate)).isFile();
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

async function markdownFiles(directory, relativeDirectory = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFiles(candidate, relativePath)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relativePath);
    }
  }
  return files;
}

const EXTERNAL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/iu;
const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,}|~{3,})/u;
const ATX_HEADING_PATTERN = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u;
const CUSTOM_ANCHOR_PATTERN = /\s*\{#([A-Za-z0-9_-]+)\}\s*$/u;

/**
 * Derive a heading anchor slug using Python-Markdown / Zensical `toc.slugify`
 * rules: strip inline Markdown formatting, decompose Unicode to ASCII, drop
 * punctuation outside `[\w\s-]`, lowercase, and collapse spaces/hyphens to one
 * hyphen.
 */
export function slugifyHeading(headingText) {
  let plain = headingText
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1");
  let previous;
  do {
    previous = plain;
    plain = plain.replace(/<[^>]+>/gu, "");
  } while (plain !== previous);
  plain = plain
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/\*([^*]+)\*/gu, "$1")
    .replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/gu, "$1$2")
    .replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/gu, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/gu, "$1");

  const ascii = [...plain.normalize("NFKD")]
    .filter((character) => (character.codePointAt(0) ?? 0) <= 0x7f)
    .join("");
  return ascii
    .replace(/[^\w\s-]/gu, "")
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/gu, "-");
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/u);
  const output = [];
  let fenceChar = null;
  let fenceLength = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const open = FENCE_OPEN_PATTERN.exec(line);
      if (open !== null) {
        fenceChar = open[1][0];
        fenceLength = open[1].length;
        output.push("");
        continue;
      }
      output.push(line);
    } else {
      const closePattern = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLength},}\\s*$`, "u");
      if (closePattern.test(line)) {
        fenceChar = null;
        fenceLength = 0;
      }
      output.push("");
    }
  }
  return output;
}

/** Extract the set of Python-Markdown / Zensical heading slugs for a page. */
export function extractHeadingSlugs(markdown) {
  const slugs = new Set();
  const lines = stripFencedCodeBlocks(markdown);

  for (const line of lines) {
    const match = ATX_HEADING_PATTERN.exec(line);
    if (match === null) continue;
    let rawHeading = match[1].trim();
    const custom = CUSTOM_ANCHOR_PATTERN.exec(rawHeading);
    let baseSlug;
    if (custom !== null) {
      baseSlug = custom[1];
      rawHeading = rawHeading.slice(0, custom.index).trim();
    } else {
      baseSlug = slugifyHeading(rawHeading);
    }
    if (baseSlug === "") continue;
    let candidate = baseSlug;
    let counter = 1;
    while (slugs.has(candidate)) {
      candidate = `${baseSlug}_${counter}`;
      counter += 1;
    }
    slugs.add(candidate);
  }
  return slugs;
}

function maskInlineCode(text) {
  let result = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === "`") {
      let ticks = 0;
      while (text[index + ticks] === "`") ticks += 1;
      const closer = "`".repeat(ticks);
      const end = text.indexOf(closer, index + ticks);
      if (end !== -1) {
        const span = text.slice(index, end + ticks);
        result += span.replace(/[^\n]/gu, " ");
        index = end + ticks;
        continue;
      }
    }
    result += text[index];
    index += 1;
  }
  return result;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

function parseLinkDestination(raw) {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    return close === -1 ? trimmed : trimmed.slice(1, close).trim();
  }
  const whitespace = /\s/u.exec(trimmed);
  return whitespace === null ? trimmed : trimmed.slice(0, whitespace.index);
}

/** Extract Markdown link targets (with 1-based line numbers) outside code blocks/spans. */
export function extractMarkdownLinks(markdown) {
  const unfenced = stripFencedCodeBlocks(markdown).join("\n");
  const masked = maskInlineCode(unfenced);
  const links = [];

  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] !== "[" || (index > 0 && masked[index - 1] === "\\")) continue;
    let labelEnd = -1;
    let bracketDepth = 0;
    for (let cursor = index + 1; cursor < masked.length; cursor += 1) {
      const ch = masked[cursor];
      if (ch === "\\" && cursor + 1 < masked.length) {
        cursor += 1;
        continue;
      }
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]") {
        if (bracketDepth === 0) {
          labelEnd = cursor;
          break;
        }
        bracketDepth -= 1;
      }
    }
    if (labelEnd === -1 || masked[labelEnd + 1] !== "(") continue;

    let destEnd = -1;
    let parenDepth = 0;
    for (let cursor = labelEnd + 2; cursor < masked.length; cursor += 1) {
      const ch = masked[cursor];
      if (ch === "\\" && cursor + 1 < masked.length) {
        cursor += 1;
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        if (parenDepth === 0) {
          destEnd = cursor;
          break;
        }
        parenDepth -= 1;
      } else if (ch === "\n") {
        break;
      }
    }
    if (destEnd === -1) continue;

    const rawTarget = parseLinkDestination(masked.slice(labelEnd + 2, destEnd));
    if (rawTarget !== "") {
      links.push({
        line: lineNumberAt(masked, labelEnd + 2),
        target: rawTarget,
      });
    }
    index = destEnd;
  }

  for (const match of masked.matchAll(/^\s{0,3}\[[^\]]+\]:\s*(\S+)/gmu)) {
    const rawTarget = parseLinkDestination(match[1]);
    if (rawTarget !== "") {
      links.push({
        line: lineNumberAt(masked, match.index ?? 0),
        target: rawTarget,
      });
    }
  }

  return links;
}

async function validatePublishedLinks(docsRoot, publishedPages, excludedPatterns) {
  const failures = [];
  const headingCache = new Map();
  const publishedSet = new Set(publishedPages);

  async function slugsFor(page) {
    if (!headingCache.has(page)) {
      const content = await readFile(path.join(docsRoot, page), "utf8");
      headingCache.set(page, extractHeadingSlugs(content));
    }
    return headingCache.get(page);
  }

  for (const page of publishedPages) {
    const content = await readFile(path.join(docsRoot, page), "utf8");
    headingCache.set(page, extractHeadingSlugs(content));
    const pageDir = path.posix.dirname(page);

    for (const { line, target } of extractMarkdownLinks(content)) {
      if (
        EXTERNAL_SCHEME_PATTERN.test(target) ||
        target.startsWith("//") ||
        target.startsWith("/") ||
        target.startsWith("?")
      ) {
        continue;
      }

      const hashIndex = target.indexOf("#");
      const rawFilePart = hashIndex === -1 ? target : target.slice(0, hashIndex);
      const rawAnchor = hashIndex === -1 ? undefined : target.slice(hashIndex + 1);
      const filePart = rawFilePart.split("?")[0];

      let targetPage;
      if (filePart === "") {
        targetPage = page;
      } else {
        const joined = pageDir === "." ? filePart : path.posix.join(pageDir, filePart);
        const normalized = path.posix.normalize(joined);
        if (normalized === ".." || normalized.startsWith("../")) {
          failures.push(
            `Documentation link policy: docs/${page}:${line}: relative link ${JSON.stringify(target)} escapes docs/.`,
          );
          continue;
        }
        if (excludedPatterns.some((pattern) => matchesGlob(normalized, pattern))) {
          failures.push(
            `Documentation link policy: docs/${page}:${line}: link ${JSON.stringify(target)} targets excluded path docs/${normalized}.`,
          );
          continue;
        }
        if (normalized.endsWith(".md")) {
          if (!publishedSet.has(normalized) && !(await isFile(path.join(docsRoot, normalized)))) {
            failures.push(
              `Documentation link policy: docs/${page}:${line}: link ${JSON.stringify(target)} targets missing page docs/${normalized}.`,
            );
            continue;
          }
          targetPage = normalized;
        } else {
          if (!(await isFile(path.join(docsRoot, normalized)))) {
            failures.push(
              `Documentation link policy: docs/${page}:${line}: link ${JSON.stringify(target)} targets missing file docs/${normalized}.`,
            );
          }
          continue;
        }
      }

      if (rawAnchor !== undefined && rawAnchor !== "") {
        let decodedAnchor = rawAnchor;
        try {
          decodedAnchor = decodeURIComponent(rawAnchor);
        } catch {
          // Keep raw anchor if percent-encoding is malformed.
        }
        const slugs = await slugsFor(targetPage);
        if (!slugs.has(decodedAnchor)) {
          failures.push(
            `Documentation link policy: docs/${page}:${line}: broken anchor ${JSON.stringify(target)} (heading #${decodedAnchor} not found in docs/${targetPage}).`,
          );
        }
      }
    }
  }

  return failures;
}

/** Validate that every documentation page is published deliberately and its local links resolve. */
export async function validateDocsNavigation(root) {
  const manifestPath = path.join(root, "docs.toml");
  const docsRoot = path.join(root, "docs");
  let manifest;
  try {
    manifest = manifestEntries(await readFile(manifestPath, "utf8"));
  } catch (error) {
    return [`Documentation navigation policy: unable to read docs.toml: ${error.message}`];
  }

  const failures = [];
  const navigation = new Set();
  for (const target of manifest.navigation) {
    if (!isSafeRelativePath(target)) {
      failures.push(
        `Documentation navigation policy: site.nav target ${JSON.stringify(target)} must be a normalized relative docs path.`,
      );
      continue;
    }
    navigation.add(target);
    if (!(await isFile(path.join(docsRoot, target)))) {
      failures.push(
        `Documentation navigation policy: site.nav target ${target} does not exist under docs/.`,
      );
    }
    if (manifest.excludes.some((pattern) => matchesGlob(target, pattern))) {
      failures.push(
        `Documentation navigation policy: site.nav target ${target} is excluded from publication.`,
      );
    }
  }

  let pages;
  try {
    pages = await markdownFiles(docsRoot);
  } catch (error) {
    return [`Documentation navigation policy: unable to read docs/: ${error.message}`];
  }
  const publishedPages = [];
  for (const page of pages.sort()) {
    const excluded = manifest.excludes.some((pattern) => matchesGlob(page, pattern));
    if (!excluded) publishedPages.push(page);
    if (!navigation.has(page) && !excluded) {
      failures.push(
        `Documentation navigation policy: docs/${page} is neither reachable from site.nav nor excluded.`,
      );
    }
  }

  failures.push(...(await validatePublishedLinks(docsRoot, publishedPages, manifest.excludes)));
  return failures;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const root = path.resolve(process.argv[2] ?? process.cwd());
  const failures = await validateDocsNavigation(root);
  if (failures.length > 0) {
    console.error("Documentation navigation and link check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log("Documentation navigation and link check passed.");
  }
}
