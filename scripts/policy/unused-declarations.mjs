import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import ts from "typescript";

export const UNUSED_BINDING_EXCEPTIONS = [];
export const UNIMPORTED_MODULE_EXCEPTIONS = [
  {
    path: "src/analytics/certificate-health.ts",
    reason:
      "Independently tested certificate-health projection retained as an explicit contract boundary; no shipping reachability is claimed.",
  },
  {
    path: "src/assessment/checks/blocklist/index.ts",
    reason:
      "Independently tested blocklist barrel retained as an explicit contract boundary; no shipping reachability is claimed.",
  },
  {
    path: "src/client/main.jsx",
    reason:
      "Browser entry module is loaded directly by index.html rather than imported by another source module.",
  },
  {
    path: "src/enrichment/classification-overrides.ts",
    reason:
      "Independently tested classification override boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/features/exports/index.ts",
    reason:
      "Independently tested scheduled-export barrel is retained as a public feature boundary; no shipping reachability is claimed.",
  },
  {
    path: "src/integrations/chat/index.ts",
    reason:
      "Independently tested callback boundary retained fail-closed pending audited-route, identity-mapping, and product-capability seams; no shipping callback reachability is claimed.",
  },
  {
    path: "src/features/tls/direct-payload.ts",
    reason:
      "Independently tested direct TLS payload boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/ingest/backfill.ts",
    reason:
      "Independently tested operator backfill boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/ingest/durable-inbox/state-machine.ts",
    reason:
      "Independently tested bounded durable-inbox state-machine increment is retained pending later reviewed ingress wiring; no shipping reachability is claimed.",
  },
  {
    path: "src/onboarding/domain-connect.ts",
    reason:
      "Independently tested Domain Connect boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/onboarding/hosted-dmarc.ts",
    reason:
      "Independently tested hosted DMARC boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/onboarding/hosted-mta-sts.ts",
    reason:
      "Independently tested hosted MTA-STS boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/onboarding/provider-dns.ts",
    reason:
      "Independently tested provider DNS boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/storage/cache.ts",
    reason:
      "Independently tested storage cache boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/storage/discovery-methods.ts",
    reason:
      "Independently tested discovery-method storage boundary is retained; no shipping reachability is claimed.",
  },
  {
    path: "src/storage/processor.ts",
    reason:
      "Independently tested processor storage boundary is retained; no shipping reachability is claimed.",
  },
];

const BINDING_COLLECTIONS = [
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

async function fileExists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

async function sourceFilesBelow(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await sourceFilesBelow(candidate)));
    } else if (
      entry.isFile() &&
      /\.(?:[cm]?[jt]sx?)$/u.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      result.push(candidate);
    }
  }
  return result;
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

function bindingReads(sourceFile) {
  const reads = new Set();
  const isEnv = (node) =>
    (ts.isIdentifier(node) && node.text === "env") ||
    (ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.name.text === "env");
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && isEnv(node.expression)) reads.add(node.name.text);
    if (
      ts.isElementAccessExpression(node) &&
      isEnv(node.expression) &&
      node.argumentExpression !== undefined &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      reads.add(node.argumentExpression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return reads;
}

function relativeModuleSpecifiers(sourceFile) {
  const specifiers = [];
  const add = (node) => {
    if (node !== undefined && ts.isStringLiteral(node) && node.text.startsWith(".")) {
      specifiers.push(node.text);
    }
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function resolveModule(importer, specifier, modules) {
  const base = path.resolve(path.dirname(importer), specifier);
  const withoutRuntimeExtension = base.replace(/\.[cm]?js$/u, "");
  for (const candidate of [
    base,
    withoutRuntimeExtension,
    `${withoutRuntimeExtension}.ts`,
    `${withoutRuntimeExtension}.tsx`,
    `${withoutRuntimeExtension}.js`,
    `${withoutRuntimeExtension}.jsx`,
    path.join(withoutRuntimeExtension, "index.ts"),
    path.join(withoutRuntimeExtension, "index.tsx"),
    path.join(withoutRuntimeExtension, "index.js"),
    path.join(withoutRuntimeExtension, "index.jsx"),
  ]) {
    if (modules.has(candidate)) return candidate;
  }
  return null;
}

function exceptionFailures(exceptions, candidates, label, keyFor) {
  const failures = [];
  const seen = new Set();
  for (const exception of exceptions) {
    const key = keyFor(exception);
    if (seen.has(key)) failures.push(`${label}: duplicate exception: ${key}.`);
    seen.add(key);
    if (typeof exception.reason !== "string" || exception.reason.trim() === "") {
      failures.push(`${label}: exception needs a non-empty reason: ${key}.`);
    } else if (
      exception.reason.trim().length < 20 ||
      exception.reason.trim().split(/\s+/u).length < 3
    ) {
      failures.push(`${label}: exception needs a substantive reason: ${key}.`);
    }
    if (!candidates.has(key)) failures.push(`${label}: exception is stale: ${key}.`);
  }
  return { failures, seen };
}

export async function validateUnusedDeclarations(
  root,
  config,
  bindingExceptions = UNUSED_BINDING_EXCEPTIONS,
  moduleExceptions = UNIMPORTED_MODULE_EXCEPTIONS,
) {
  const sourceRoot = path.join(root, "src");
  if (!(await fileExists(sourceRoot))) throw new Error("required input is missing: src/");
  const files = await sourceFilesBelow(sourceRoot);
  const modules = new Set(files);
  const reads = new Set();
  const imported = new Set();

  for (const file of files) {
    const source = await readFile(file, "utf8");
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    for (const name of bindingReads(parsed)) reads.add(name);
    for (const specifier of relativeModuleSpecifiers(parsed)) {
      const resolved = resolveModule(file, specifier, modules);
      if (resolved !== null) imported.add(resolved);
    }
  }

  const declarations = bindingDeclarations(config);
  const unusedBindings = declarations.filter(({ name }) => !reads.has(name));
  const bindingCandidates = new Set(
    unusedBindings.map(({ environment, name }) => `${environment}:${name}`),
  );
  const bindingExceptionResult = exceptionFailures(
    bindingExceptions,
    bindingCandidates,
    "Unused binding declaration",
    ({ environment, name }) => `${environment}:${name}`,
  );

  const entrypoints = new Set(
    Object.values(config.env ?? {})
      .map((worker) => worker.main)
      .filter((main) => typeof main === "string")
      .map((main) => path.resolve(root, main)),
  );
  const unimportedModules = files.filter((file) => !imported.has(file) && !entrypoints.has(file));
  const moduleCandidates = new Set(
    unimportedModules.map((file) => path.relative(root, file).split(path.sep).join("/")),
  );
  const moduleExceptionResult = exceptionFailures(
    moduleExceptions,
    moduleCandidates,
    "Unimported source module",
    ({ path: modulePath }) => modulePath,
  );

  return [
    ...bindingExceptionResult.failures,
    ...moduleExceptionResult.failures,
    ...unusedBindings
      .filter(({ environment, name }) => !bindingExceptionResult.seen.has(`${environment}:${name}`))
      .map(
        ({ environment, name }) =>
          `Unused binding declaration: ${environment} binding ${name} is never read under src/.`,
      ),
    ...unimportedModules
      .map((file) => path.relative(root, file).split(path.sep).join("/"))
      .filter((relative) => !moduleExceptionResult.seen.has(relative))
      .map((relative) => `Unimported source module: ${relative} has no importer under src/.`),
  ];
}
