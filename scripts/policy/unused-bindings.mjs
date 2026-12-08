import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { parseAst, stringLiteralValue, walkAst } from "../shared/estree.mjs";
import { BINDING_COLLECTIONS, sourceFilesBelow } from "./config-docs.mjs";

export const UNUSED_BINDING_EXCEPTIONS = [];

async function fileExists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

function bindingDeclarations(config) {
  const declarations = [];
  for (const [environment, worker] of Object.entries(config.env ?? {})) {
    const add = (value) => {
      if (typeof value === "string" && value !== "") {
        declarations.push({ environment, name: value });
      }
    };

    add(worker.assets?.binding);
    add(worker.ai?.binding);
    add(worker.browser?.binding);
    add(worker.images?.binding);
    add(worker.version_metadata?.binding);
    for (const binding of worker.durable_objects?.bindings ?? []) add(binding.name);
    for (const binding of worker.queues?.producers ?? []) add(binding.binding);
    for (const [collection, field] of BINDING_COLLECTIONS) {
      for (const binding of worker[collection] ?? []) add(binding[field]);
    }
  }
  return declarations;
}

function bindingReads(program) {
  const reads = new Set();
  const isEnv = (node) =>
    (node?.type === "Identifier" && node.name === "env") ||
    (node?.type === "MemberExpression" &&
      !node.computed &&
      node.object?.type === "ThisExpression" &&
      node.property?.type === "Identifier" &&
      node.property.name === "env");
  walkAst(program, (node) => {
    if (node.type !== "MemberExpression" || !isEnv(node.object)) return;
    if (!node.computed && node.property?.type === "Identifier") {
      reads.add(node.property.name);
    } else if (node.computed) {
      const key = stringLiteralValue(node.property);
      if (key !== null) reads.add(key);
    }
  });
  return reads;
}

function exceptionFailures(exceptions, candidates) {
  const failures = [];
  const seen = new Set();
  for (const exception of exceptions) {
    const key = `${exception.environment}:${exception.name}`;
    if (seen.has(key)) failures.push(`Unused binding declaration: duplicate exception: ${key}.`);
    seen.add(key);
    if (typeof exception.reason !== "string" || exception.reason.trim() === "") {
      failures.push(`Unused binding declaration: exception needs a non-empty reason: ${key}.`);
    } else if (
      exception.reason.trim().length < 20 ||
      exception.reason.trim().split(/\s+/u).length < 3
    ) {
      failures.push(`Unused binding declaration: exception needs a substantive reason: ${key}.`);
    }
    if (!candidates.has(key))
      failures.push(`Unused binding declaration: exception is stale: ${key}.`);
  }
  return { failures, seen };
}

export async function validateUnusedBindings(
  root,
  config,
  bindingExceptions = UNUSED_BINDING_EXCEPTIONS,
) {
  const sourceRoot = path.join(root, "src");
  if (!(await fileExists(sourceRoot))) throw new Error("required input is missing: src/");
  const files = await sourceFilesBelow(sourceRoot);
  const reads = new Set();

  for (const file of files) {
    const source = await readFile(file, "utf8");
    const parsed = parseAst(file, source);
    for (const name of bindingReads(parsed)) reads.add(name);
  }

  const declarations = bindingDeclarations(config);
  const unusedBindings = declarations.filter(({ name }) => !reads.has(name));
  const bindingCandidates = new Set(
    unusedBindings.map(({ environment, name }) => `${environment}:${name}`),
  );
  const bindingExceptionResult = exceptionFailures(bindingExceptions, bindingCandidates);

  return [
    ...bindingExceptionResult.failures,
    ...unusedBindings
      .filter(({ environment, name }) => !bindingExceptionResult.seen.has(`${environment}:${name}`))
      .map(
        ({ environment, name }) =>
          `Unused binding declaration: ${environment} binding ${name} is never read under src/.`,
      ),
  ];
}
