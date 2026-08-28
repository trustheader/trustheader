#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  validateFixtureDomain,
  validateReportId,
  validateSourceIp,
} from "./render-wave31-population.mjs";

const PLACEHOLDER_PREFIX = "__WAVE31_";

/**
 * Render the direct-only Wave 31 failure-report transport proof. It is a controlled report and is
 * operator-included only if a root-performed audited override is explicitly applied; never authentic.
 *
 * @param {{ domain: string, sourceIp: string, reportId: string }} options
 * @returns {Promise<string>}
 */
export async function renderWave31FailureProof(options) {
  const domain = validateFixtureDomain(options?.domain);
  const sourceIp = validateSourceIp(options?.sourceIp);
  const reportId = validateReportId(options?.reportId);
  const template = await readFile(
    new URL("wave31-failure-proof.eml.tmpl", import.meta.url),
    "utf8",
  );
  const rendered = template
    .replaceAll("__WAVE31_FIXTURE_DOMAIN__", domain)
    .replaceAll("__WAVE31_SOURCE_IP__", sourceIp)
    .replaceAll("__WAVE31_REPORT_ID__", reportId)
    .replace(/\r?\n/gu, "\r\n");
  if (rendered.includes(PLACEHOLDER_PREFIX)) {
    throw new Error("Wave 31 failure proof template has an unreplaced placeholder.");
  }
  return rendered;
}

function argumentsMap(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for ${argument}`);
    values.set(argument.slice(2), value);
    index += 1;
  }
  return values;
}

function required(values, name) {
  const value = values.get(name);
  if (value === undefined || value.trim() === "") throw new Error(`--${name} is required.`);
  return value;
}

async function main() {
  const values = argumentsMap(process.argv.slice(2));
  process.stdout.write(
    await renderWave31FailureProof({
      domain: required(values, "domain"),
      sourceIp: required(values, "source-ip"),
      reportId: required(values, "report-id"),
    }),
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
