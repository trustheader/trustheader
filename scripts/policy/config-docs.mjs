import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parseAst, stringLiteralValue, unwrapExpression, walkAst } from "../shared/estree.mjs";
import { parseJsonc } from "../shared/jsonc.mjs";

// Every deployed declaration is operator-facing. The empty list is deliberate: there
// are currently no generated, internal-only bindings that can be safely undocumented.
export const CONFIG_DOCUMENTATION_SKIP_LIST = [];
export const OPTIONAL_SOURCE_CONFIGURATION = ["DEMO_MODE", "RAW_ARCHIVE_RETENTION_DAYS"];

export const BINDING_COLLECTIONS = [
  ["analytics_engine_datasets", "binding"],
  ["d1_databases", "binding"],
  ["dispatch_namespaces", "binding"],
  ["hyperdrive", "binding"],
  ["kv_namespaces", "binding"],
  ["mtls_certificates", "binding"],
  ["r2_buckets", "binding"],
  ["ratelimits", "name"],
  ["send_email", "name"],
  ["services", "binding"],
  ["secrets_store_secrets", "binding"],
  ["vectorize", "binding"],
  ["workflows", "binding"],
];

function declarations(config) {
  const names = new Set();
  for (const worker of [config, ...Object.values(config.env ?? {})]) {
    if (worker === null || typeof worker !== "object") continue;
    for (const name of Object.keys(worker.vars ?? {})) names.add(name);
    for (const name of [
      worker.assets?.binding,
      worker.ai?.binding,
      worker.browser?.binding,
      worker.images?.binding,
      worker.version_metadata?.binding,
    ]) {
      if (typeof name === "string" && name !== "") names.add(name);
    }
    for (const binding of worker.durable_objects?.bindings ?? []) {
      if (typeof binding?.name === "string" && binding.name !== "") names.add(binding.name);
    }
    for (const binding of worker.queues?.producers ?? []) {
      if (typeof binding?.binding === "string" && binding.binding !== "")
        names.add(binding.binding);
    }
    for (const [collection, field] of BINDING_COLLECTIONS) {
      for (const binding of worker[collection] ?? []) {
        const name = binding?.[field];
        if (typeof name === "string" && name !== "") names.add(name);
      }
    }
  }
  return names;
}

export async function sourceFilesBelow(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFilesBelow(candidate)));
    else if (
      entry.isFile() &&
      /\.(?:[cm]?[jt]sx?)$/u.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    )
      files.push(candidate);
  }
  return files;
}

function sourceReads(source, label) {
  const reads = new Set();
  const program = parseAst(label, source);
  const isEnv = (node) => {
    const target = unwrapExpression(node);
    return (
      (target?.type === "Identifier" && target.name === "env") ||
      (target?.type === "MemberExpression" &&
        !target.computed &&
        target.property?.type === "Identifier" &&
        target.property.name === "env")
    );
  };
  walkAst(program, (node) => {
    if (node.type === "MemberExpression") {
      if (!node.computed && node.property?.type === "Identifier") {
        if (isEnv(node.object) || /^[A-Z][A-Z0-9_]+$/u.test(node.property.name)) {
          reads.add(node.property.name);
        }
      } else if (node.computed && isEnv(node.object)) {
        const key = stringLiteralValue(node.property);
        if (key !== null) reads.add(key);
      }
    }
    if (
      node.type === "Literal" &&
      typeof node.value === "string" &&
      /^[A-Z][A-Z0-9_]+$/u.test(node.value)
    ) {
      reads.add(node.value);
    }
  });
  return reads;
}

function markdownTables(markdown) {
  const tables = [];
  let current = [];
  for (const line of markdown.split("\n")) {
    if (line.startsWith("|")) current.push(line);
    else if (current.length > 0) {
      tables.push(current);
      current = [];
    }
  }
  if (current.length > 0) tables.push(current);
  return tables;
}

function namesInRow(row) {
  const names = new Set();
  for (const match of row.matchAll(/`([A-Z][A-Z0-9_]+)`/gu)) names.add(match[1]);
  return names;
}

function documentedNames(markdown) {
  const names = new Set();
  for (const table of markdownTables(markdown)) {
    const header = table[0] ?? "";
    if (!/^\|\s*(?:Key|Binding|Name)\s*\|/u.test(header)) continue;
    for (const row of table.slice(2)) {
      const declarationCells = /\|\s*Name\s*\|\s*Store binding\s*\|/u.test(header)
        ? row
        : (row.split("|")[1] ?? "");
      for (const name of namesInRow(declarationCells)) names.add(name);
    }
  }
  return names;
}

function sourceReaderEvidence(markdown) {
  const evidence = new Map();
  for (const table of markdownTables(markdown)) {
    if (!/^\|\s*Declarations\s*\|\s*Source reader\s*\|/u.test(table[0] ?? "")) continue;
    for (const row of table.slice(2)) {
      const source = /`(src\/[A-Za-z0-9_./-]+)`/u.exec(row)?.[1];
      if (source === undefined) continue;
      for (const name of namesInRow(row)) evidence.set(name, source);
    }
  }
  return evidence;
}

function skipListFailures(candidates, skipList) {
  const failures = [];
  const seen = new Set();
  for (const entry of skipList) {
    const name = entry?.name;
    if (typeof name !== "string" || name === "") {
      failures.push("Configuration documentation: skip-list entry needs a declaration name.");
      continue;
    }
    if (seen.has(name))
      failures.push(`Configuration documentation: duplicate skip-list entry: ${name}.`);
    seen.add(name);
    if (typeof entry.reason !== "string" || entry.reason.trim().split(/\s+/u).length < 3) {
      failures.push(
        `Configuration documentation: skip-list entry needs a substantive reason: ${name}.`,
      );
    }
    if (!candidates.has(name))
      failures.push(`Configuration documentation: skip-list entry is stale: ${name}.`);
  }
  return { failures, names: seen };
}

export async function validateConfigurationDocumentation(
  root,
  skipList = CONFIG_DOCUMENTATION_SKIP_LIST,
) {
  const [configText, markdown, files] = await Promise.all([
    readFile(path.join(root, "wrangler.jsonc"), "utf8"),
    readFile(path.join(root, "docs/operations/configuration.md"), "utf8"),
    sourceFilesBelow(path.join(root, "src")),
  ]);
  const declared = declarations(parseJsonc(configText, "wrangler.jsonc"));
  const reads = new Set();
  const readsByPath = new Map();
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    const fileReads = sourceReads(await readFile(file, "utf8"), file);
    readsByPath.set(relative, fileReads);
    for (const name of fileReads) reads.add(name);
  }
  const candidates = new Set([...declared, ...OPTIONAL_SOURCE_CONFIGURATION]);
  const skips = skipListFailures(candidates, skipList);
  const documented = documentedNames(markdown);
  const evidence = sourceReaderEvidence(markdown);
  const failures = [...skips.failures];
  for (const name of [...candidates].sort()) {
    if (!documented.has(name) && !skips.names.has(name)) {
      failures.push(`Configuration documentation: deployed declaration is undocumented: ${name}.`);
    }
    if (!evidence.has(name) && !skips.names.has(name)) {
      failures.push(
        `Configuration documentation: documented declaration needs source-reader evidence: ${name}.`,
      );
    }
  }
  for (const name of [...documented].sort()) {
    if (!candidates.has(name) && !reads.has(name)) {
      failures.push(`Configuration documentation: documentation row is stale: ${name}.`);
    }
  }
  for (const [name, source] of evidence) {
    if (!candidates.has(name) && !reads.has(name)) {
      failures.push(`Configuration documentation: source-reader evidence is stale: ${name}.`);
      continue;
    }
    if (!readsByPath.get(source)?.has(name)) {
      failures.push(
        `Configuration documentation: source-reader evidence does not read ${name}: ${source}.`,
      );
    }
  }
  return failures;
}
