#!/usr/bin/env node
/* global console */

import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseAst, unwrapExpression, walkAst } from "../shared/estree.mjs";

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
  const candidate = unwrapExpression(node);
  if (candidate === null || candidate === undefined) return 0;
  if (
    candidate.type === "Literal" &&
    candidate.regex === undefined &&
    (typeof candidate.value === "string" ||
      typeof candidate.value === "number" ||
      typeof candidate.value === "boolean" ||
      candidate.value === null)
  ) {
    return 1;
  }
  if (candidate.type === "TemplateLiteral" && candidate.expressions.length === 0) {
    return 1;
  }
  if (candidate.type === "ArrayExpression") {
    return candidate.elements.reduce((count, element) => count + literalLeafCount(element), 0);
  }
  if (candidate.type === "ObjectExpression") {
    return candidate.properties.reduce((count, property) => {
      if (property.type === "Property" && !property.shorthand) {
        return count + literalLeafCount(property.value);
      }
      return count;
    }, 0);
  }
  return 0;
}

function containsEmbeddedDatasetCandidate(sourceText, fileName) {
  const program = parseAst(fileName, sourceText);
  let found = false;
  walkAst(program, (node) => {
    if (found) return false;
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.init !== null
    ) {
      const leafCount = literalLeafCount(node.init);
      if (
        DATASET_IDENTIFIER.test(node.id.name) &&
        (leafCount >= EMBEDDED_DATASET_LITERAL_FLOOR ||
          (leafCount > 0 && EXPLICIT_DATASET_IDENTIFIER.test(node.id.name)))
      ) {
        found = true;
        return false;
      }
    }
  });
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
  let handle;
  let content;
  try {
    handle = await open(absolutePath, "r");
    const info = await handle.stat();
    if (!info.isFile()) {
      failures.push(`${label}: reviewed input ${relativePath} must identify a file.`);
      return;
    }
    content = await handle.readFile();
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      failures.push(`${label}: reviewed input ${relativePath} does not exist.`);
      return;
    }
    throw error;
  } finally {
    await handle?.close();
  }
  const digest = createHash("sha256").update(content).digest("hex");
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
