#!/usr/bin/env node
/* global console */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript-compiler-api";

const ACQUISITION_MODES = new Set([
  "not-acquired",
  "repository-bundled",
  "runtime-fetch",
  "source-embedded",
]);
const ACTIVE_VERDICTS = new Set(["conditional", "permitted"]);
const DATA_EXTENSIONS = new Set([".csv", ".dat", ".geojson", ".json", ".mmdb", ".ndjson", ".tsv"]);
const SHA256 = /^[a-f0-9]{64}$/u;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const DATASET_IDENTIFIER = /(?:catalog(?:ue)?|dataset|facts?|ranges?|reference|registry|seeds?)/iu;
const EXPLICIT_DATASET_IDENTIFIER = /^(?:catalogue|dataset|ranges|referenceData|registry|seeds)$/iu;
const EMBEDDED_DATASET_LITERAL_FLOOR = 12;

async function exists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

async function filesBelow(directory) {
  if (!(await exists(directory))) return [];
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await filesBelow(candidate)));
    else if (entry.isFile()) result.push(candidate);
  }
  return result;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isExcluded(relativePath, excludedScopes) {
  return excludedScopes.some(
    (scope) => relativePath === scope || relativePath.startsWith(`${scope}/`),
  );
}

function metadataDigest(entry) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        status: entry.status,
        sourceUrls: entry.sourceUrls,
        checkedAt: entry.checkedAt,
        licence: entry.licence,
        acquisitionMode: entry.acquisitionMode,
        redistribution: entry.redistribution,
        consumers: entry.consumers,
      }),
    )
    .digest("hex");
}

function literalLeafCount(node) {
  if (ts.isParenthesizedExpression(node)) return literalLeafCount(node.expression);
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
    return literalLeafCount(node.expression);
  }
  if (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return 1;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.reduce((count, element) => count + literalLeafCount(element), 0);
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.reduce((count, property) => {
      if (ts.isPropertyAssignment(property)) return count + literalLeafCount(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) return count;
      return count;
    }, 0);
  }
  return 0;
}

function containsEmbeddedDatasetCandidate(sourceText, fileName) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, false);
  let found = false;
  function visit(node) {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const leafCount = literalLeafCount(node.initializer);
      if (
        DATASET_IDENTIFIER.test(node.name.text) &&
        (leafCount >= EMBEDDED_DATASET_LITERAL_FLOOR ||
          (leafCount > 0 && EXPLICIT_DATASET_IDENTIFIER.test(node.name.text)))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

async function validateReviewedInput(root, entry, input, excludedScopes, reviewedPaths, failures) {
  const label = `Dataset ${entry.id}`;
  if (!nonEmptyString(input?.path) || !SHA256.test(input?.sha256 ?? "")) {
    failures.push(`${label}: each reviewed input requires a relative path and lowercase SHA-256.`);
    return;
  }
  const relativePath = input.path.split(path.sep).join("/");
  const normalizedPath = path.posix.normalize(relativePath);
  if (
    path.isAbsolute(input.path) ||
    path.win32.isAbsolute(input.path) ||
    normalizedPath !== relativePath ||
    normalizedPath === ".." ||
    normalizedPath.startsWith("../") ||
    isExcluded(relativePath, excludedScopes)
  ) {
    failures.push(`${label}: reviewed input ${input.path} is outside the shipped-data inventory.`);
    return;
  }
  if (reviewedPaths.has(relativePath)) {
    failures.push(`${label}: reviewed input ${relativePath} is assigned more than once.`);
    return;
  }
  reviewedPaths.add(relativePath);
  const absolutePath = path.join(root, relativePath);
  if (!(await exists(absolutePath))) {
    failures.push(`${label}: reviewed input ${relativePath} does not exist.`);
    return;
  }
  if (!(await stat(absolutePath)).isFile()) {
    failures.push(`${label}: reviewed input ${relativePath} must identify a file.`);
    return;
  }
  const digest = createHash("sha256")
    .update(await readFile(absolutePath))
    .digest("hex");
  if (digest !== input.sha256) {
    failures.push(
      `${label}: ${relativePath} changed since licence review (recorded ${input.sha256}, actual ${digest}). Review source, licence, acquisition mode and redistribution before updating the digest.`,
    );
  }
}

export async function validateDatasetLicences(root) {
  const failures = [];
  const inventoryPath = path.join(root, "docs/data-sources/inventory.json");
  let inventory;
  try {
    inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  } catch (error) {
    return [
      `Dataset licence policy: unable to read docs/data-sources/inventory.json: ${error.message}`,
    ];
  }

  if (inventory.schemaVersion !== 1)
    failures.push("Dataset licence policy: schemaVersion must be 1.");
  const excludedScopes = Array.isArray(inventory.excludedScopes) ? inventory.excludedScopes : [];
  for (const required of ["e2e", "report-inbox", "test"]) {
    if (!excludedScopes.includes(required)) {
      failures.push(`Dataset licence policy: excludedScopes must include ${required}.`);
    }
  }
  if (!Array.isArray(inventory.entries) || inventory.entries.length === 0) {
    failures.push("Dataset licence policy: entries must be a non-empty array.");
    return failures;
  }

  const ids = new Set();
  const reviewedPaths = new Set();
  for (const entry of inventory.entries) {
    const label = `Dataset ${entry?.id ?? "<missing-id>"}`;
    if (!nonEmptyString(entry?.id) || ids.has(entry.id)) {
      failures.push(`${label}: id must be a unique non-empty string.`);
      continue;
    }
    ids.add(entry.id);
    if (!nonEmptyString(entry.name)) failures.push(`${label}: name is required.`);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(entry.checkedAt ?? "")) {
      failures.push(`${label}: checkedAt must be an ISO calendar date.`);
    }
    if (!ACQUISITION_MODES.has(entry.acquisitionMode)) {
      failures.push(
        `${label}: acquisitionMode must explicitly distinguish fetching, bundling, embedded data or non-acquisition.`,
      );
    }
    if (!nonEmptyString(entry.licence?.spdx) || !nonEmptyString(entry.licence?.evidenceUrl)) {
      failures.push(`${label}: licence SPDX expression and evidence URL are required.`);
    }
    if (!nonEmptyString(entry.redistribution?.evidence)) {
      failures.push(`${label}: redistribution evidence is required.`);
    }
    if (
      !Array.isArray(entry.sourceUrls) ||
      !Array.isArray(entry.consumers) ||
      !Array.isArray(entry.reviewedInputs)
    ) {
      failures.push(`${label}: sourceUrls, consumers and reviewedInputs must be arrays.`);
      continue;
    }
    if (!SHA256.test(entry.reviewedMetadataSha256 ?? "")) {
      failures.push(`${label}: reviewedMetadataSha256 must record an explicit metadata review.`);
    } else {
      const actualMetadataDigest = metadataDigest(entry);
      if (actualMetadataDigest !== entry.reviewedMetadataSha256) {
        failures.push(
          `${label}: source, licence, acquisition mode, redistribution or consumer metadata changed since review. Review the change before updating reviewedMetadataSha256 to ${actualMetadataDigest}.`,
        );
      }
    }

    if (entry.status === "active") {
      if (
        entry.sourceUrls.length === 0 ||
        entry.sourceUrls.some((value) => !nonEmptyString(value))
      ) {
        failures.push(`${label}: active data requires at least one recorded source.`);
      }
      if (entry.consumers.length === 0 || entry.consumers.some((value) => !nonEmptyString(value))) {
        failures.push(`${label}: active data requires at least one recorded consumer.`);
      }
      if (entry.reviewedInputs.length === 0) {
        failures.push(
          `${label}: active data requires at least one reviewed acquisition or bundled input.`,
        );
      }
      if (["NOASSERTION", "NONE"].includes(entry.licence?.spdx)) {
        failures.push(`${label}: active data cannot have unknown licence terms.`);
      }
      if (!ACTIVE_VERDICTS.has(entry.redistribution?.verdict)) {
        failures.push(
          `${label}: active data must have a permitted or conditional redistribution verdict.`,
        );
      }
      if (entry.acquisitionMode === "not-acquired") {
        failures.push(`${label}: active data cannot use the not-acquired mode.`);
      }
    } else if (entry.status === "denied") {
      if (entry.acquisitionMode !== "not-acquired" || entry.redistribution?.verdict !== "blocked") {
        failures.push(`${label}: denied data must remain not-acquired with a blocked verdict.`);
      }
      if (entry.consumers.length !== 0 || entry.reviewedInputs.length !== 0) {
        failures.push(`${label}: denied data cannot have consumers or shipped inputs.`);
      }
    } else {
      failures.push(`${label}: status must be active or denied.`);
    }

    for (const consumer of entry.consumers) {
      if (nonEmptyString(consumer) && !(await exists(path.join(root, consumer)))) {
        failures.push(`${label}: consumer ${consumer} does not exist.`);
      }
    }
    for (const input of entry.reviewedInputs) {
      await validateReviewedInput(root, entry, input, excludedScopes, reviewedPaths, failures);
    }
  }

  const sourceFiles = await filesBelow(path.join(root, "src"));
  for (const absolutePath of sourceFiles) {
    const relativePath = path.relative(root, absolutePath).split(path.sep).join("/");
    if (DATA_EXTENSIONS.has(path.extname(relativePath)) && !reviewedPaths.has(relativePath)) {
      failures.push(
        `Dataset licence policy: shipped data file ${relativePath} is not assigned to a reviewed dataset.`,
      );
    }
    if (
      SOURCE_EXTENSIONS.has(path.extname(relativePath)) &&
      !reviewedPaths.has(relativePath) &&
      containsEmbeddedDatasetCandidate(await readFile(absolutePath, "utf8"), relativePath)
    ) {
      failures.push(
        `Dataset licence policy: source-embedded dataset candidate ${relativePath} is not assigned to a reviewed dataset.`,
      );
    }
  }

  return failures;
}

async function main() {
  const root = path.resolve(process.argv[2] ?? process.cwd());
  const failures = await validateDatasetLicences(root);
  if (failures.length > 0) {
    console.error("Dataset licence check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("Dataset licence check passed.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
