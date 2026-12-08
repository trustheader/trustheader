#!/usr/bin/env node
/* global console */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const BASELINE_RELATIVE_PATH = "scripts/policy/public-identifiers-baseline.json";
const PACKAGE_LOCK_PATH = "package-lock.json";
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const HISTORY_BLOB_BATCH_SIZE = 16;
const DOCUMENTATION_DOMAINS = ["example.com", "example.net", "example.org"];
const FICTIONAL_DOMAINS = new Set([...DOCUMENTATION_DOMAINS, "localhost"]);
const FICTIONAL_SUFFIXES = [".example", ".invalid", ".test", ".localhost"];
// A DMARC report address has to be deliverable, so a no-reply mailbox is never one. Git authorship
// trailers carry these on every commit, and each would otherwise need its own per-commit baseline
// entry - a treadmill that leaves main red until a follow-up commit lands.
const NON_DELIVERABLE_MAILBOX_LABELS = new Set([
  "noreply",
  "no-reply",
  "donotreply",
  "do-not-reply",
]);
const FILE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "css",
  "csv",
  "d.ts",
  "gif",
  "html",
  "ico",
  "jpeg",
  "jpg",
  "js",
  "json",
  "jsx",
  "map",
  "md",
  "mjs",
  "mts",
  "pdf",
  "png",
  "sql",
  "svg",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
]);
const SOURCE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
// Package registries, open-source code forges and public funding platforms that appear in npm
// lockfile metadata (`resolved` and `funding` URLs). Exact-match only and scoped strictly to
// `package-lock.json` so private hostnames in the lockfile and public hostnames in any other file
// are still reported.
const PUBLIC_LOCKFILE_HOSTNAMES = new Set([
  "api.github.com",
  "bitbucket.org",
  "buymeacoffee.com",
  "codeberg.org",
  "codeload.github.com",
  "eslint.org",
  "github.com",
  "gitlab.com",
  "jsr.io",
  "ko-fi.com",
  "liberapay.com",
  "npm.jsr.io",
  "npm.pkg.github.com",
  "npmjs.com",
  "npmjs.org",
  "opencollective.com",
  "patreon.com",
  "paypal.com",
  "paypal.me",
  "polar.sh",
  "raw.githubusercontent.com",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "sr.ht",
  "thanks.dev",
  "tidelift.com",
  "www.bitbucket.org",
  "www.buymeacoffee.com",
  "www.github.com",
  "www.gitlab.com",
  "www.npmjs.com",
  "www.npmjs.org",
  "www.opencollective.com",
  "www.patreon.com",
  "www.paypal.com",
]);
const EXACT_DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const URL_AUTHORITY_HOST_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]+@)?([^/:?#\s]+)/iu;
const DOMAIN_PATTERN =
  /(?<![a-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9_-])/giu;
const EMAIL_PATTERN =
  /(?<![a-z0-9._%+-])[a-z0-9._%+-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9_-])/giu;
const OPAQUE_ID_PATTERN =
  /["']?(?<key>account(?:[_ -]?id)?|zone(?:[_ -]?id)?|tenant(?:[_ -]?id)?|worker(?:[_ -]?(?:version|id))?|custom(?:[_ -]?hostname)?(?:[_ -]?id)?)["']?\s*[:=]\s*["']?(?<value>[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\b/giu;
const RUNNER_PATTERN =
  /\b(?:fv-az\d+-\d+|ip-(?:10|172|192)-[a-z0-9-]+|(?:self-hosted|github)-runner-[a-z0-9-]+)\b/giu;
const UUID_PATTERN = /\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/giu;

function runGit(root, args, input) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: null,
    input,
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function normalizeDomain(value) {
  return value.toLowerCase().replace(/\.+$/u, "");
}

function hasBinaryControlBytes(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      ((codePoint >= 0 && codePoint <= 8) ||
        (codePoint >= 11 && codePoint <= 12) ||
        (codePoint >= 14 && codePoint <= 31))
    ) {
      return true;
    }
  }
  return false;
}

function isFictionalDomain(value) {
  const domain = normalizeDomain(value);
  if (FICTIONAL_DOMAINS.has(domain)) return true;
  // RFC 6761 §6.5 reserves these documentation domains and every name within them.
  if (DOCUMENTATION_DOMAINS.some((apex) => domain.endsWith(`.${apex}`))) return true;
  return FICTIONAL_SUFFIXES.some((suffix) => domain.endsWith(suffix));
}

function isPublicLockfileHostname(value) {
  return PUBLIC_LOCKFILE_HOSTNAMES.has(normalizeDomain(value));
}

function extractUrlHost(value) {
  if (typeof value !== "string") return null;
  const match = URL_AUTHORITY_HOST_PATTERN.exec(value.trim());
  if (!match) return null;
  const host = normalizeDomain(match[1]);
  return EXACT_DOMAIN_PATTERN.test(host) ? host : null;
}

function scanPackageLockMetadataHosts(rawText, findings, { includeFictional = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;

  const inspectUrl = (candidate) => {
    const host = extractUrlHost(candidate);
    if (host === null) return;
    if ((!includeFictional && isFictionalDomain(host)) || isPublicLockfileHostname(host)) return;
    addFinding(findings, "domain-or-hostname", host);
  };

  const inspectPackage = (entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
    inspectUrl(entry.resolved);
    const funding = entry.funding;
    if (typeof funding === "string") inspectUrl(funding);
    else if (Array.isArray(funding)) {
      for (const item of funding) {
        if (typeof item === "string") inspectUrl(item);
        else if (typeof item === "object" && item !== null) inspectUrl(item.url);
      }
    } else if (typeof funding === "object" && funding !== null) {
      inspectUrl(funding.url);
    }
    if (typeof entry.dependencies === "object" && entry.dependencies !== null) {
      for (const child of Object.values(entry.dependencies)) inspectPackage(child);
    }
  };

  if (typeof parsed.packages === "object" && parsed.packages !== null) {
    for (const pkg of Object.values(parsed.packages)) inspectPackage(pkg);
  }
  inspectPackage(parsed);
}

function isNonDeliverableAddress(value) {
  const separator = value.lastIndexOf("@");
  const localPart = value.slice(0, separator).toLowerCase();
  if (NON_DELIVERABLE_MAILBOX_LABELS.has(localPart)) return true;
  // A forge that hands out per-user sender addresses marks them with the same word as a DNS label.
  const labels = normalizeDomain(value.slice(separator + 1)).split(".");
  return labels.some((label) => NON_DELIVERABLE_MAILBOX_LABELS.has(label));
}

/**
 * An RFC 8601 `ptype.property` name in an assignment (`smtp.mailfrom=`, `header.from =`) is a
 * property name, not a hostname. Only exactly two labels with a registered ptype count, and only
 * when an `=` follows, so a bare `smtp.<name>` hostname is still reported.
 */
function isAuthenticationResultsProperty(value, text, end) {
  return (
    /^(?:smtp|header|body|policy)\.[a-z][a-z0-9-]*$/iu.test(value) && /^\s*=/u.test(text.slice(end))
  );
}

function isFileExtension(value) {
  const parts = value.toLowerCase().split(".");
  const extension = parts.slice(-2).join(".");
  return FILE_EXTENSIONS.has(extension) || FILE_EXTENSIONS.has(parts.at(-1));
}

function sourceNonCodeSpans(text) {
  const spans = [];
  const record = (start, end) => {
    if (start < end) spans.push([start, end]);
  };
  const scanQuoted = (start) => {
    const quote = text[start];
    let index = start + 1;
    while (index < text.length) {
      if (text[index] === "\\") index += 2;
      else if (text[index] === quote) {
        index += 1;
        break;
      } else index += 1;
    }
    const end = Math.min(index, text.length);
    record(start, end);
    return end;
  };
  const scanComment = (start, block) => {
    const end = block ? text.indexOf("*/", start + 2) : text.indexOf("\n", start + 2);
    const next = end === -1 ? text.length : block ? end + 2 : end;
    record(start, next);
    return next;
  };
  const regexPrefixKeywords = new Set([
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "of",
    "return",
    "throw",
    "typeof",
    "void",
    "yield",
  ]);
  const canStartRegex = (start) => {
    const prefix = text.slice(0, start).trimEnd();
    if (prefix.length === 0) return true;
    if (prefix.endsWith("++") || prefix.endsWith("--")) return false;
    if ("([{=,:;!?&|+-*%^~<>".includes(prefix.at(-1))) return true;
    const keyword = prefix.match(/([A-Za-z_$][\w$]*)$/u)?.[1];
    return regexPrefixKeywords.has(keyword);
  };
  const scanRegex = (start) => {
    let characterClass = false;
    let index = start + 1;
    while (index < text.length) {
      const character = text[index];
      if (character === "\\") index += 2;
      else if (character === "[") {
        characterClass = true;
        index += 1;
      } else if (character === "]" && characterClass) {
        characterClass = false;
        index += 1;
      } else if (character === "/" && !characterClass) {
        index += 1;
        while (/[A-Za-z]/u.test(text[index] ?? "")) index += 1;
        record(start, index);
        return index;
      } else if (character === "\n" || character === "\r") {
        // Invalid or ambiguous source is reported rather than excluded as member-access code.
        record(start, index);
        return index;
      } else index += 1;
    }
    record(start, text.length);
    return text.length;
  };
  const scanTemplate = (start) => {
    const frames = [{ type: "template", textStart: start }];
    let index = start + 1;
    while (index < text.length && frames.length > 0) {
      const frame = frames.at(-1);
      const character = text[index];
      const next = text[index + 1];
      if (frame.type === "template") {
        if (character === "\\") index += 2;
        else if (character === "`") {
          index += 1;
          record(frame.textStart, index);
          frames.pop();
          if (frames.length === 0) return index;
        } else if (character === "$" && next === "{") {
          record(frame.textStart, index + 2);
          frames.push({ type: "interpolation", braces: 0, start: index + 2 });
          index += 2;
        } else index += 1;
      } else if (character === "'" || character === '"') index = scanQuoted(index);
      else if (character === "`") {
        frames.push({ type: "template", textStart: index });
        index += 1;
      } else if (character === "/" && (next === "/" || next === "*")) {
        index = scanComment(index, next === "*");
      } else if (character === "/" && canStartRegex(index)) {
        index = scanRegex(index);
      } else if (character === "{") {
        frame.braces += 1;
        index += 1;
      } else if (character === "}") {
        if (frame.braces === 0) {
          frames.pop();
          const template = frames.at(-1);
          if (template?.type === "template") template.textStart = index + 1;
        } else frame.braces -= 1;
        index += 1;
      } else index += 1;
    }
    for (const frame of frames) {
      if (frame.type === "template") record(frame.textStart, text.length);
      else {
        // Unterminated interpolation is uncertain source, so report rather than exclude matches.
        record(frame.start, text.length);
      }
    }
    return text.length;
  };
  for (let index = 0; index < text.length; ) {
    const character = text[index];
    const next = text[index + 1];
    if (character === "'" || character === '"') index = scanQuoted(index);
    else if (character === "`") index = scanTemplate(index);
    else if (character === "/" && (next === "/" || next === "*")) {
      index = scanComment(index, next === "*");
    } else if (character === "/" && canStartRegex(index)) {
      index = scanRegex(index);
    } else index += 1;
  }
  return spans
    .sort(([leftStart], [rightStart]) => leftStart - rightStart)
    .reduce((merged, [start, end]) => {
      const previous = merged.at(-1);
      if (previous !== undefined && start <= previous[1]) previous[1] = Math.max(previous[1], end);
      else merged.push([start, end]);
      return merged;
    }, []);
}

function isSourceNonCodePosition(spans, position) {
  let lower = 0;
  let upper = spans.length - 1;
  while (lower <= upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    const [start, end] = spans[middle];
    if (position < start) upper = middle - 1;
    else if (position >= end) lower = middle + 1;
    else return true;
  }
  return false;
}

function isUnquotedSourceMemberAccess(value, sourceCode, sourceNonCode, start) {
  // A dotted identifier in source code is a property read, not a hostname literal. Strings and
  // comments are scanned as text; uncertain lexical state is therefore reported rather than dropped.
  return (
    sourceCode &&
    !isSourceNonCodePosition(sourceNonCode, start) &&
    /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/u.test(value)
  );
}

function hasSensitiveDomainContext(text, start) {
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const prefix = text.slice(Math.max(lineStart, start - 220), start);
  const name =
    "(?:domain|hostname|host|origin|recipient|address|endpoint|target|url|uri|report|mail|tenant|zone|account|worker)";
  const keyValue = new RegExp(
    `${name}[\\w -]{0,32}["']?\\s*[:=]\\s*["']?(?:https?:\\/\\/)?[^"'\\s]{0,40}$`,
    "iu",
  );
  const xmlValue = new RegExp(`<${name}[^>]*>\\s*(?:https?:\\/\\/)?[^<\\s]{0,40}$`, "iu");
  return keyValue.test(prefix) || xmlValue.test(prefix);
}

export function identifierFingerprint(identifierClass, normalizedValue) {
  return createHash("sha256").update(`${identifierClass}\u0000${normalizedValue}`).digest("hex");
}

function decodedText(buffer) {
  if (buffer.byteLength > MAX_TEXT_BYTES) return [];
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return [];
  }
  if (hasBinaryControlBytes(raw)) return [];

  const result = [raw];
  try {
    const parsed = JSON.parse(raw);
    const strings = [];
    const visit = (value) => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value !== null && typeof value === "object") Object.values(value).forEach(visit);
    };
    visit(parsed);
    result.push(strings.join("\n"));
  } catch {
    // Ordinary text still receives the raw-text scan. JSON decoding is additive.
  }
  return result;
}

function historyBlobs(root, objects) {
  if (objects.length === 0) return [];
  const descriptions = runGit(
    root,
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    `${objects.join("\n")}\n`,
  )
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const blobObjects = descriptions
    .map((line) => line.split(" "))
    .filter(([, type]) => type === "blob")
    .map(([object, , sizeText]) => ({ object, size: Number(sizeText) }));
  if (blobObjects.length === 0) return [];

  const result = blobObjects
    .filter(({ size }) => size > MAX_TEXT_BYTES)
    .map(({ object }) => ({ object, content: Buffer.alloc(0) }));
  const scannableObjects = blobObjects.filter(({ size }) => size <= MAX_TEXT_BYTES);
  for (
    let batchStart = 0;
    batchStart < scannableObjects.length;
    batchStart += HISTORY_BLOB_BATCH_SIZE
  ) {
    const batch = scannableObjects.slice(batchStart, batchStart + HISTORY_BLOB_BATCH_SIZE);
    const output = runGit(
      root,
      ["cat-file", "--batch"],
      `${batch.map(({ object }) => object).join("\n")}\n`,
    );
    let offset = 0;
    while (offset < output.length) {
      const lineEnd = output.indexOf(0x0a, offset);
      if (lineEnd === -1) throw new Error("git cat-file batch output ended before its header");
      const [object, type, sizeText] = output.subarray(offset, lineEnd).toString("utf8").split(" ");
      const size = Number(sizeText);
      if (type !== "blob" || !Number.isSafeInteger(size) || size < 0) {
        throw new Error("git cat-file batch returned an invalid blob header");
      }
      const contentStart = lineEnd + 1;
      const contentEnd = contentStart + size;
      if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
        throw new Error("git cat-file batch output ended before a blob completed");
      }
      result.push({
        object,
        content: output.subarray(contentStart, contentEnd),
      });
      offset = contentEnd + 1;
    }
  }
  return result;
}

function opaqueIdentifierClass(key, value) {
  const normalizedKey = key.toLowerCase().replace(/[ _-]/gu, "");
  if (normalizedKey.startsWith("account")) return "account-id";
  if (normalizedKey.startsWith("zone")) return "zone-id";
  if (normalizedKey.startsWith("tenant")) return "tenant-id";
  if (normalizedKey.includes("version") || value.includes("-")) return "worker-version-id";
  if (normalizedKey.startsWith("custom")) return "custom-hostname-id";
  return "worker-id";
}

function addFinding(findings, identifierClass, value) {
  const normalizedValue = value.toLowerCase();
  const fingerprint = identifierFingerprint(identifierClass, normalizedValue);
  findings.set(`${identifierClass}:${fingerprint}`, {
    identifierClass,
    fingerprint,
  });
}

/**
 * Finds sensitive identifier shapes without returning their values. JSON fields are scanned after
 * decoding so escaped values cannot bypass the policy.
 */
function scanTextValues(
  texts,
  { includeFictional = false, sourceCode = false, packageLock = false } = {},
) {
  const findings = new Map();
  for (const text of texts) {
    const sourceNonCode = sourceCode ? sourceNonCodeSpans(text) : [];
    const emailSpans = [];
    for (const match of text.matchAll(EMAIL_PATTERN)) {
      const value = match[0].toLowerCase();
      const domain = value.slice(value.lastIndexOf("@") + 1);
      if (!includeFictional && isFictionalDomain(domain)) continue;
      // The span is recorded before the skip so the surrounding domain is not reported separately.
      emailSpans.push([match.index, (match.index ?? 0) + value.length]);
      if (isNonDeliverableAddress(value)) continue;
      addFinding(findings, "report-address", value);
    }

    for (const match of text.matchAll(DOMAIN_PATTERN)) {
      const start = match.index ?? 0;
      if (emailSpans.some(([from, to]) => start >= from && start < to)) continue;
      const domain = normalizeDomain(match[0]);
      if (
        (!includeFictional && isFictionalDomain(domain)) ||
        (packageLock && isPublicLockfileHostname(domain)) ||
        isFileExtension(domain) ||
        isAuthenticationResultsProperty(match[0], text, start + match[0].length) ||
        isUnquotedSourceMemberAccess(match[0], sourceCode, sourceNonCode, start) ||
        !hasSensitiveDomainContext(text, start)
      ) {
        continue;
      }
      addFinding(findings, "domain-or-hostname", domain);
    }

    for (const match of text.matchAll(OPAQUE_ID_PATTERN)) {
      const key = match.groups?.key;
      const value = match.groups?.value;
      if (key !== undefined && value !== undefined) {
        addFinding(findings, opaqueIdentifierClass(key, value), value.toLowerCase());
      }
    }

    for (const match of text.matchAll(UUID_PATTERN)) {
      const start = match.index ?? 0;
      const lineStart = text.lastIndexOf("\n", start) + 1;
      const prefix = text.slice(Math.max(lineStart, start - 160), start);
      if (/\b(?:worker|version|script|deployment)[\w -]{0,80}$/iu.test(prefix)) {
        addFinding(findings, "worker-version-id", match[0].toLowerCase());
      }
    }

    for (const match of text.matchAll(RUNNER_PATTERN)) {
      addFinding(findings, "runner-hostname", match[0].toLowerCase());
    }
  }
  if (packageLock && texts.length > 0) {
    scanPackageLockMetadataHosts(texts[0], findings, { includeFictional });
  }
  return [...findings.values()];
}

export function scanDecodedContent(buffer, options) {
  return scanTextValues(decodedText(buffer), options);
}

function optionsForPaths(options, paths) {
  const pathList = [...(paths ?? [])];
  return {
    ...options,
    sourceCode: pathList.some((candidate) =>
      SOURCE_EXTENSIONS.has(path.extname(candidate).toLowerCase()),
    ),
    packageLock:
      pathList.length > 0 && pathList.every((candidate) => candidate === PACKAGE_LOCK_PATH),
  };
}

async function exists(candidate) {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

async function currentPaths(root) {
  const trackedAndUntracked = runGit(root, ["ls-files", "-co", "--exclude-standard", "-z"])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  // Match checkout content, while still checking non-ignored new files before they are committed.
  const candidates = [...new Set(trackedAndUntracked)].sort();
  const present = await Promise.all(
    candidates.map(async (candidate) =>
      (await exists(path.join(root, candidate))) ? candidate : undefined,
    ),
  );
  return present.filter((candidate) => candidate !== undefined);
}

// Scan the link text that Git stores without following the link. Only in-repo targets are scanned
// independently under their own paths, if included in the current path list.
async function currentContent(absolutePath) {
  const info = await lstat(absolutePath);
  return info.isSymbolicLink() ? Buffer.from(await readlink(absolutePath)) : readFile(absolutePath);
}

function loadBaseline(buffer) {
  const baseline = JSON.parse(buffer.toString("utf8"));
  if (baseline.schemaVersion !== 1 && baseline.schemaVersion !== 2) {
    throw new Error("identifier baseline schemaVersion must be 1 or 2");
  }
  for (const section of ["history", "commits", "current"]) {
    if (!Array.isArray(baseline[section])) {
      throw new Error(`identifier baseline ${section} must be an array`);
    }
  }
  if (baseline.packageLockHistory !== undefined && !Array.isArray(baseline.packageLockHistory)) {
    throw new Error("identifier baseline packageLockHistory must be an array");
  }
  if (
    (baseline.schemaVersion === 2 || baseline.historyRejects !== undefined) &&
    !Array.isArray(baseline.historyRejects)
  ) {
    throw new Error("identifier baseline historyRejects must be an array");
  }
  return baseline;
}

function baselineKey(record) {
  return `${record.identifierClass}:${record.fingerprint}`;
}

function canonicalPackageLockHistoryIdentity(content) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed.version !== "string" ||
    typeof parsed.packages !== "object" ||
    parsed.packages === null ||
    Array.isArray(parsed.packages) ||
    typeof parsed.packages[""] !== "object" ||
    parsed.packages[""] === null ||
    Array.isArray(parsed.packages[""]) ||
    typeof parsed.packages[""].version !== "string"
  ) {
    return null;
  }
  delete parsed.version;
  delete parsed.packages[""].version;
  return createHash("sha256")
    .update(`${PACKAGE_LOCK_PATH}\u0000${JSON.stringify(parsed)}`)
    .digest("hex");
}

function historicalIdentity(pathnames, object, content) {
  if (pathnames?.size !== 1 || !pathnames.has(PACKAGE_LOCK_PATH)) return object;
  const canonical = canonicalPackageLockHistoryIdentity(content);
  return canonical === null ? object : `package-lock-root-version-neutral:${canonical}`;
}

function historicalObjectPaths(root, objectLines, revision) {
  const paths = new Map();
  const rawHistory = runGit(root, [
    "log",
    revision,
    "--root",
    "--raw",
    "--no-renames",
    "--abbrev=40",
    "-z",
    "--format=",
  ])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  for (let index = 0; index < rawHistory.length; index += 2) {
    const metadata = rawHistory[index];
    const pathname = rawHistory[index + 1];
    if (metadata === undefined || pathname === undefined || !metadata.startsWith(":")) continue;
    const fields = metadata.slice(1).trim().split(/\s+/u);
    if (fields.length < 5) continue;
    for (const object of fields.slice(2, 4)) {
      if (/^[0-9a-f]{40}$/u.test(object) && !/^0+$/u.test(object)) {
        const objectPaths = paths.get(object) ?? new Set();
        objectPaths.add(pathname);
        paths.set(object, objectPaths);
      }
    }
  }
  for (const line of objectLines) {
    const separator = line.indexOf(" ");
    if (separator === -1) continue;
    const object = line.slice(0, separator);
    const objectPaths = paths.get(object) ?? new Set();
    objectPaths.add(line.slice(separator + 1));
    paths.set(object, objectPaths);
  }
  return paths;
}

function historicalPathKeys(pathnames, object) {
  if (pathnames === undefined || pathnames.size === 0) return [`git-object:${object}`];
  return [...pathnames].sort();
}

function baselineSet(records, sourceKey) {
  return new Set(records.map((record) => `${record[sourceKey]}:${baselineKey(record)}`));
}

function historicalAllowances(baseline, blobs, historyPaths, options = {}) {
  const historySourceKey = baseline.schemaVersion === 1 ? "object" : "path";
  const allowedHistory = baselineSet(baseline.history, historySourceKey);
  const allowedCanonicalHistory = baselineSet(baseline.packageLockHistory ?? [], "identity");
  const rejectedHistory = baselineSet(baseline.historyRejects ?? [], "object");

  // Schema 1 recorded both the object and the canonical lockfile identity. Promote any reviewed
  // object-only lockfile record while reading the legacy shape so migration cannot lose approval.
  if (baseline.schemaVersion === 1) {
    for (const { object, content } of blobs) {
      const pathnames = historyPaths.get(object);
      const identity = historicalIdentity(pathnames, object, content);
      if (identity === object) continue;
      for (const finding of scanTextValues(
        decodedText(content),
        optionsForPaths(options, pathnames),
      )) {
        if (allowedHistory.has(`${object}:${baselineKey(finding)}`)) {
          allowedCanonicalHistory.add(`${identity}:${baselineKey(finding)}`);
        }
      }
    }
  }

  return { allowedCanonicalHistory, allowedHistory, rejectedHistory };
}

function isHistoricalFindingAllowed(baseline, allowances, { object, identity, pathname, finding }) {
  const key = baselineKey(finding);
  if (allowances.rejectedHistory.has(`${object}:${key}`)) return false;
  if (identity !== object) {
    return (
      allowances.allowedCanonicalHistory.has(`${identity}:${key}`) ||
      (baseline.schemaVersion === 1 && allowances.allowedHistory.has(`${object}:${key}`))
    );
  }
  const source = baseline.schemaVersion === 1 ? object : pathname;
  return allowances.allowedHistory.has(`${source}:${key}`);
}

function proposedRecord(scope, source, finding) {
  return { ...finding, [scope]: source };
}

function headEntries(root) {
  const output = runGit(root, ["ls-tree", "-r", "-z", "HEAD"]);
  return output
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const separator = record.indexOf("\t");
      const [mode, type, object] = record.slice(0, separator).split(" ");
      return { mode, type, object, path: record.slice(separator + 1) };
    })
    .filter((entry) => entry.type === "blob");
}

function historicalObjectLines(root, revision) {
  return runGit(root, ["rev-list", "--objects", revision])
    .toString("utf8")
    .split("\n")
    .filter(Boolean);
}

function historicalInventory(root) {
  // CI checks out only the tested head (shallow by default). Its ancestors, when available,
  // belong to that same history; unrelated local branches, remote refs and tags do not.
  const objectLines = historicalObjectLines(root, "HEAD");
  const historyPaths = historicalObjectPaths(root, objectLines, "HEAD");
  const objects = [...new Set(objectLines.map((line) => line.split(" ", 1)[0]))];
  return {
    objectLines,
    historyPaths,
    objects,
    blobs: historyBlobs(root, objects),
  };
}

function acceptedHistoryMatches(root, findings, blobContents, options) {
  try {
    if (
      runGit(root, ["rev-parse", "--is-shallow-repository"]).toString("utf8").trim() !== "false"
    ) {
      return null;
    }
    const revision = runGit(root, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
      .toString("utf8")
      .trim();
    runGit(root, ["merge-base", "--is-ancestor", revision, "HEAD"]);

    // Use the paths that existed in accepted history, not aliases introduced by the change.
    // Reuse the already inspected HEAD-reachable blobs; this cannot widen the enforcement scan.
    const historyPaths = historicalObjectPaths(
      root,
      historicalObjectLines(root, revision),
      revision,
    );
    const remaining = new Set(findings.map(baselineKey));
    const matches = new Set();
    for (const [object, pathnames] of historyPaths) {
      const content = blobContents.get(object);
      if (content === undefined) continue;
      for (const finding of scanDecodedContent(content, optionsForPaths(options, pathnames))) {
        const key = baselineKey(finding);
        if (remaining.delete(key)) matches.add(key);
      }
      if (remaining.size === 0) break;
    }
    return matches;
  } catch {
    // Unavailable comparison changes the label, never whether a finding fails the policy.
    return null;
  }
}

function classifyHistoryFindings(root, findings, blobContents, options) {
  if (findings.length === 0) return;
  const matches = acceptedHistoryMatches(root, findings, blobContents, options);
  for (const finding of findings) {
    finding.historyStatus =
      matches === null
        ? "origin-unknown"
        : matches.has(baselineKey(finding))
          ? "pre-existing-unbaselined"
          : "new";
  }
}

export function migratePublicIdentifierBaseline(root, legacyBaseline, options = {}) {
  if (legacyBaseline.schemaVersion !== 1) {
    throw new Error("identifier baseline migration requires schemaVersion 1 input");
  }
  const absoluteRoot = path.resolve(root);
  const { historyPaths, blobs } = historicalInventory(absoluteRoot);
  const blobContents = new Map(blobs.map(({ object, content }) => [object, content]));
  const history = [];
  const packageLockHistory = [...(legacyBaseline.packageLockHistory ?? [])];

  for (const record of legacyBaseline.history) {
    const content = blobContents.get(record.object);
    if (content === undefined) {
      throw new Error(`cannot migrate unreachable historical object ${record.object}`);
    }
    const pathnames = historyPaths.get(record.object);
    const identity = historicalIdentity(pathnames, record.object, content);
    const finding = {
      identifierClass: record.identifierClass,
      fingerprint: record.fingerprint,
    };
    if (identity !== record.object) {
      packageLockHistory.push(proposedRecord("identity", identity, finding));
      continue;
    }
    for (const pathname of historicalPathKeys(pathnames, record.object)) {
      history.push(proposedRecord("path", pathname, finding));
    }
  }

  const migrated = {
    schemaVersion: 2,
    history: deduplicate(history, "path"),
    historyRejects: [],
    commits: deduplicate(legacyBaseline.commits, "commit"),
    current: deduplicate(legacyBaseline.current, "path"),
    packageLockHistory: deduplicate(packageLockHistory, "identity"),
  };
  const initialComparison = compareHistoricalBaselineVerdicts(
    absoluteRoot,
    legacyBaseline,
    migrated,
    options,
  );
  const invalidNarrowing = initialComparison.differences.filter(
    ({ beforeAccepted, afterAccepted }) => beforeAccepted && !afterAccepted,
  );
  if (invalidNarrowing.length > 0) {
    throw new Error(
      `identifier baseline migration rejected ${invalidNarrowing.length} previously accepted verdicts`,
    );
  }
  migrated.historyRejects = deduplicate(
    initialComparison.differences.map(({ object, identifierClass, fingerprint }) => ({
      object,
      identifierClass,
      fingerprint,
    })),
    "object",
  );
  return migrated;
}

export function compareHistoricalBaselineVerdicts(root, before, after, options = {}) {
  const absoluteRoot = path.resolve(root);
  const { objectLines, historyPaths, objects, blobs } = historicalInventory(absoluteRoot);
  const beforeAllowances = historicalAllowances(before, blobs, historyPaths, options);
  const afterAllowances = historicalAllowances(after, blobs, historyPaths, options);
  const differences = [];
  let textBlobs = 0;
  let verdicts = 0;

  for (const { object, content } of blobs) {
    const texts = decodedText(content);
    if (texts.length > 0) textBlobs += 1;
    const pathnames = historyPaths.get(object);
    const detected = scanTextValues(texts, optionsForPaths(options, pathnames));
    const identity = historicalIdentity(pathnames, object, content);
    const pathKeys =
      identity === object ? historicalPathKeys(pathnames, object) : [PACKAGE_LOCK_PATH];
    for (const finding of detected) {
      for (const pathname of pathKeys) {
        verdicts += 1;
        const context = { object, identity, pathname, finding };
        const beforeAccepted = isHistoricalFindingAllowed(before, beforeAllowances, context);
        const afterAccepted = isHistoricalFindingAllowed(after, afterAllowances, context);
        if (beforeAccepted !== afterAccepted) {
          differences.push({
            object,
            path: pathname,
            identifierClass: finding.identifierClass,
            fingerprint: finding.fingerprint,
            beforeAccepted,
            afterAccepted,
          });
        }
      }
    }
  }

  return {
    reachableObjects: new Set(objectLines.map((line) => line.split(" ", 1)[0])).size,
    inspectedObjects: objects.length,
    historyBlobs: blobs.length,
    historyTextBlobs: textBlobs,
    verdicts,
    differences: differences.sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    ),
  };
}

export async function scanRepository(root, options = {}) {
  const absoluteRoot = path.resolve(root);
  const baselinePath = path.join(absoluteRoot, options.baselinePath ?? BASELINE_RELATIVE_PATH);
  const baseline = options.baseline ?? loadBaseline(await readFile(baselinePath));
  const allowedCommits = baselineSet(baseline.commits, "commit");
  const allowedCurrent = baselineSet(baseline.current, "path");
  const findings = [];
  const proposed = {
    history: [],
    commits: [],
    current: [],
    packageLockHistory: [],
  };
  const coverage = {
    historyBlobs: 0,
    historyTextBlobs: 0,
    commitMessages: 0,
    headPaths: 0,
    currentPaths: 0,
    currentTextPaths: 0,
  };

  const { historyPaths, blobs } = historicalInventory(absoluteRoot);
  const blobContents = new Map(blobs.map(({ object, content }) => [object, content]));
  const allowances = historicalAllowances(baseline, blobs, historyPaths, options);
  for (const { object, content } of blobs) {
    coverage.historyBlobs += 1;
    const texts = decodedText(content);
    const pathnames = historyPaths.get(object);
    const detected = scanTextValues(texts, optionsForPaths(options, pathnames));
    const identity = historicalIdentity(pathnames, object, content);
    if (texts.length > 0) coverage.historyTextBlobs += 1;
    for (const finding of detected) {
      if (identity !== object) {
        proposed.packageLockHistory.push(proposedRecord("identity", identity, finding));
        if (
          !isHistoricalFindingAllowed(baseline, allowances, {
            object,
            identity,
            pathname: PACKAGE_LOCK_PATH,
            finding,
          })
        ) {
          findings.push({
            scope: "history",
            path: PACKAGE_LOCK_PATH,
            ...finding,
          });
        }
        continue;
      }
      for (const pathname of historicalPathKeys(pathnames, object)) {
        proposed.history.push(proposedRecord("path", pathname, finding));
        if (
          !isHistoricalFindingAllowed(baseline, allowances, {
            object,
            identity,
            pathname,
            finding,
          })
        ) {
          findings.push({ scope: "history", path: pathname, ...finding });
        }
      }
    }
  }

  classifyHistoryFindings(absoluteRoot, findings, blobContents, options);

  const commits = runGit(absoluteRoot, ["rev-list", "HEAD"])
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  for (const commit of commits) {
    coverage.commitMessages += 1;
    const message = runGit(absoluteRoot, ["show", "-s", "--format=%B", commit]);
    for (const finding of scanDecodedContent(message, options)) {
      proposed.commits.push(proposedRecord("commit", commit, finding));
      if (!allowedCommits.has(`${commit}:${baselineKey(finding)}`)) {
        findings.push({
          scope: "commit",
          path: `git-commit:${commit.slice(0, 12)}`,
          ...finding,
        });
      }
    }
  }

  // Current allowlist records are intentionally derived from HEAD, never a dirty overlay. A
  // concurrent edit therefore cannot silently become an accepted value while the baseline is made.
  for (const entry of headEntries(absoluteRoot)) {
    coverage.headPaths += 1;
    const content = blobContents.get(entry.object);
    if (content === undefined)
      throw new Error(`HEAD blob ${entry.object} was absent from history scan`);
    for (const finding of scanTextValues(
      decodedText(content),
      optionsForPaths(options, [entry.path]),
    )) {
      proposed.current.push(proposedRecord("path", entry.path, finding));
    }
  }

  for (const relativePath of await currentPaths(absoluteRoot)) {
    coverage.currentPaths += 1;
    const content = await currentContent(path.join(absoluteRoot, relativePath));
    const texts = decodedText(content);
    const detected = scanTextValues(texts, optionsForPaths(options, [relativePath]));
    if (texts.length > 0) coverage.currentTextPaths += 1;
    for (const finding of detected) {
      // Baseline proposals come only from HEAD above, never from a dirty or untracked overlay.
      if (!allowedCurrent.has(`${relativePath}:${baselineKey(finding)}`)) {
        findings.push({ scope: "current", path: relativePath, ...finding });
      }
    }
  }

  return { coverage, findings, proposed };
}

function deduplicate(records, sourceKey) {
  const seen = new Set();
  return records
    .filter((record) => {
      const key = `${record[sourceKey]}:${baselineKey(record)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

export function createBaseline(proposed) {
  return {
    schemaVersion: 2,
    history: deduplicate(proposed.history, "path"),
    historyRejects: [],
    commits: deduplicate(proposed.commits, "commit"),
    current: deduplicate(proposed.current, "path"),
    packageLockHistory: deduplicate(proposed.packageLockHistory ?? [], "identity"),
  };
}

/** Renders a human-readable finding without exposing the value or fingerprint. */
export function formatIdentifierFinding({ scope, historyStatus, path, identifierClass }) {
  const historyLabels = {
    new: "new fingerprint",
    "pre-existing-unbaselined": "pre-existing unbaselined fingerprint",
    "origin-unknown": "fingerprint origin unknown",
  };
  const label = historyStatus === undefined ? scope : `${scope}: ${historyLabels[historyStatus]}`;
  return `[${label}] ${path}: ${identifierClass}`;
}

function parseArguments(args) {
  const result = {
    root: process.cwd(),
    baselinePath: undefined,
    writeBaseline: undefined,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--root") result.root = args[++index];
    else if (args[index] === "--baseline") result.baselinePath = args[++index];
    else if (args[index] === "--write-baseline") result.writeBaseline = args[++index];
    else if (args[index] === "--json") result.json = true;
    else throw new Error(`unknown argument: ${args[index]}`);
  }
  return result;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const provisional = {
    schemaVersion: 2,
    history: [],
    historyRejects: [],
    commits: [],
    current: [],
    packageLockHistory: [],
  };
  const baselinePath = options.writeBaseline ?? BASELINE_RELATIVE_PATH;
  const result = await scanRepository(
    options.root,
    options.writeBaseline === undefined
      ? { baselinePath: options.baselinePath }
      : { baseline: provisional },
  );
  if (options.writeBaseline !== undefined) {
    const destination = path.resolve(options.root, options.writeBaseline);
    await writeFile(destination, `${JSON.stringify(createBaseline(result.proposed), null, 2)}\n`);
    console.log(`Identifier baseline written: ${baselinePath} (values are fingerprinted).`);
    return;
  }
  if (options.json) {
    console.log(JSON.stringify({ coverage: result.coverage, findings: result.findings }, null, 2));
  } else if (result.findings.length === 0) {
    console.log(`Public identifier check passed: ${JSON.stringify(result.coverage)}.`);
  } else {
    console.error("Public identifier check failed (matched values are intentionally withheld):");
    const reported = new Set();
    for (const finding of result.findings) {
      const line = formatIdentifierFinding(finding);
      if (reported.has(line)) continue;
      reported.add(line);
      console.error(`- ${line}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
