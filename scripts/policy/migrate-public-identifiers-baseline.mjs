#!/usr/bin/env node
/* global console */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  compareHistoricalBaselineVerdicts,
  migratePublicIdentifierBaseline,
} from "./public-identifiers.mjs";

const DEFAULT_BASELINE = "scripts/policy/public-identifiers-baseline.json";

function parseArguments(args) {
  const result = {
    root: process.cwd(),
    input: DEFAULT_BASELINE,
    output: DEFAULT_BASELINE,
  };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--root") result.root = args[++index];
    else if (args[index] === "--input") result.input = args[++index];
    else if (args[index] === "--output") result.output = args[++index];
    else throw new Error(`unknown argument: ${args[index]}`);
  }
  return result;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const root = path.resolve(options.root);
  const input = path.resolve(root, options.input);
  const output = path.resolve(root, options.output);
  const before = JSON.parse(await readFile(input, "utf8"));
  const after = migratePublicIdentifierBaseline(root, before);
  const comparison = compareHistoricalBaselineVerdicts(root, before, after);
  if (comparison.differences.length > 0) {
    throw new Error(
      `identifier baseline migration changed ${comparison.differences.length} historical verdicts`,
    );
  }

  const serialized = `${JSON.stringify(after, null, 2)}\n`;
  await writeFile(output, serialized);
  console.log(
    JSON.stringify({
      inputSchemaVersion: before.schemaVersion,
      outputSchemaVersion: after.schemaVersion,
      reachableObjects: comparison.reachableObjects,
      historyBlobs: comparison.historyBlobs,
      historyTextBlobs: comparison.historyTextBlobs,
      verdictsCompared: comparison.verdicts,
      verdictDifferences: comparison.differences.length,
      legacyRejectionsPreserved: after.historyRejects.length,
      outputBytes: Buffer.byteLength(serialized),
    }),
  );
}

if (import.meta.main) await main();
