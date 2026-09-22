import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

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
  const excludeMatch = /^exclude\s*=\s*\[([\s\S]*?)^\s*\]/mu.exec(source);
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

/** Validate that every documentation page is published deliberately. */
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
  for (const page of pages.sort()) {
    if (!navigation.has(page) && !manifest.excludes.some((pattern) => matchesGlob(page, pattern))) {
      failures.push(
        `Documentation navigation policy: docs/${page} is neither reachable from site.nav nor excluded.`,
      );
    }
  }
  return failures;
}
