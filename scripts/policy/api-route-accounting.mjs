import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import ts from "typescript-compiler-api";

export const PROGRAMMATIC_ONLY_ROUTES = [
  {
    method: "GET",
    path: "/api/v1/inbound/capture-disposition",
    reason:
      "Authenticated operator readback of the latest expired capture window's count-only disposal ledger, without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/inbound/capture-disposition",
    reason:
      "Authenticated operator disposal of the latest expired capture window's bounded tenant cohort, without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/receipts/:receiptId/authenticity-refresh",
    reason:
      "Audited operator repair of one named historical receipt through the supported API, without a dashboard control.",
  },
  ...[
    ["GET", "/api/v1/inbound/correspondents"],
    ["GET", "/api/v1/inbound/correspondents/:domain"],
    ["GET", "/api/v1/inbound/signals"],
    ["GET", "/api/v1/inbound/posture"],
    ["GET", "/api/v1/inbound/setup"],
    ["POST", "/api/v1/inbound/setup"],
    ["PATCH", "/api/v1/inbound/setup"],
    ["GET", "/api/v1/domains/:domain/bimi-reporting"],
    ["GET", "/api/v1/domains/:domain/hosted-spf"],
    ["PUT", "/api/v1/domains/:domain/hosted-spf"],
    ["DELETE", "/api/v1/domains/:domain/hosted-spf"],
    ["GET", "/api/v1/relay"],
    ["POST", "/api/v1/relay"],
    ["GET", "/api/v1/domains/:domain/probe"],
    ["POST", "/api/v1/domains/:domain/probe"],
  ].map(([method, routePath]) => ({
    method,
    path: routePath,
    reason: "Fail-closed registry seam reserved for its commissioned Wave 27 implementation lane.",
  })),
  {
    method: "POST",
    path: "/api/v1/pending-changes/detect",
    reason:
      "Authenticated drift detector invoked by scheduled or operator automation without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/proof-dns/scratch",
    reason:
      "Fail-closed registry seam for an admin-only proof-window operation without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/proof-dns/teardown",
    reason:
      "Fail-closed registry seam for an admin-only proof-window operation without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/proof-dns/hosted-spf-fixture-teardown",
    reason:
      "Fail-closed admin proof-window cleanup whose target is derived from durable hosted-SPF state.",
  },
  {
    method: "POST",
    path: "/api/v1/alerts/template-trigger",
    reason:
      "Authenticated test harness for exercising alert-template delivery without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/diagnostics/counters/rebuild",
    reason:
      "Authenticated admin-only staging rebuild used to verify the diagnostics counter projection without a dashboard control.",
  },
  {
    method: "POST",
    path: "/api/v1/reports/synthetic-control/resolve",
    reason:
      "Authenticated cleanup control used only after deployed-browser synthetic evidence, without a dashboard control.",
  },
];

function isSubstantiveReason(reason) {
  return reason.length >= 20 && reason.split(/\s+/u).filter(Boolean).length >= 3;
}

async function fileExists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

const SOURCE_EXTENSIONS = [".js", ".jsx", ".ts", ".tsx"];

async function resolveModuleSpecifier(fromPath, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromPath), specifier);
  const candidates =
    path.extname(base) === ""
      ? [
          ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
          ...SOURCE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
        ]
      : [base];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  throw new Error(`unable to resolve local import ${specifier} from ${fromPath}.`);
}

function localModuleSpecifiers(sourceFile) {
  const specifiers = new Set();
  const visit = (node) => {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const specifier = textOf(node.moduleSpecifier);
      if (specifier !== null) specifiers.add(specifier);
    }
    if (ts.isImportDeclaration(node)) {
      const specifier = textOf(node.moduleSpecifier);
      if (specifier !== null) specifiers.add(specifier);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined
    ) {
      const specifier = textOf(node.arguments[0]);
      if (specifier !== null) specifiers.add(specifier);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

async function mountedClientSources(root) {
  const clientRoot = path.join(root, "src/client");
  const entrypoint = await resolveModuleSpecifier(path.join(clientRoot, "entry"), "./main");
  if (entrypoint === null)
    throw new Error("required mounted client entrypoint src/client/main is missing.");

  const mounted = new Set();
  const pending = [entrypoint];
  while (pending.length > 0) {
    const sourcePath = pending.pop();
    if (mounted.has(sourcePath)) continue;
    mounted.add(sourcePath);
    const source = await readFile(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(
      sourcePath,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JSX,
    );
    for (const specifier of localModuleSpecifiers(sourceFile)) {
      const dependency = await resolveModuleSpecifier(sourcePath, specifier);
      if (dependency !== null) pending.push(dependency);
    }
  }
  return mounted;
}

function textOf(node) {
  if (node === undefined) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function routeKey(route) {
  return `${route.method} ${route.path}`;
}

function propertyValue(object, name) {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const propertyName = property.name;
    if (
      (ts.isIdentifier(propertyName) || ts.isStringLiteral(propertyName)) &&
      propertyName.text === name
    ) {
      return property.initializer;
    }
  }
  return undefined;
}

function canonicalRoutes(
  source,
  label,
  importedRoutes = new Map(),
  declarationName = "API_V1_ROUTES",
) {
  const sourceFile = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, true);
  let declaration;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === declarationName
    ) {
      declaration = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const initializer = declaration?.initializer;
  const array =
    initializer !== undefined && ts.isAsExpression(initializer)
      ? initializer.expression
      : initializer;
  if (array === undefined || !ts.isArrayLiteralExpression(array)) {
    throw new Error(`${label} must export ${declarationName} as an array literal.`);
  }

  const routes = [];
  for (const entry of array.elements) {
    if (
      ts.isSpreadElement(entry) &&
      ts.isPropertyAccessExpression(entry.expression) &&
      ts.isIdentifier(entry.expression.expression) &&
      entry.expression.name.text === "routes"
    ) {
      const imported = importedRoutes.get(entry.expression.expression.text);
      if (imported === undefined) {
        throw new Error(`${label} has an unresolved route-module spread.`);
      }
      routes.push(...imported);
      continue;
    }
    if (!ts.isObjectLiteralExpression(entry)) {
      throw new Error(`${label} API_V1_ROUTES entries must be object literals.`);
    }
    const method = textOf(propertyValue(entry, "method"));
    const routePath = textOf(propertyValue(entry, "path"));
    if (method === null || routePath === null || !routePath.startsWith("/api/v1/")) {
      throw new Error(
        `${label} API_V1_ROUTES entries need literal method and /api/v1 path values.`,
      );
    }
    routes.push({ method: method.toUpperCase(), path: routePath });
  }

  const duplicates = routes.filter(
    (route, index) => routes.findIndex((item) => routeKey(item) === routeKey(route)) !== index,
  );
  if (duplicates.length > 0) {
    throw new Error(`${label} API_V1_ROUTES contains duplicate route ${routeKey(duplicates[0])}.`);
  }
  return routes;
}

async function importedApiRouteModules(routePath, source) {
  const sourceFile = ts.createSourceFile(routePath, source, ts.ScriptTarget.Latest, true);
  const imported = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
    const namespace = statement.importClause.namedBindings;
    if (!ts.isNamespaceImport(namespace)) continue;
    const specifier = textOf(statement.moduleSpecifier);
    if (specifier === null || !specifier.startsWith("./modules/")) continue;
    const modulePath = await resolveModuleSpecifier(routePath, specifier);
    if (modulePath === null) continue;
    imported.set(
      namespace.name.text,
      canonicalRoutes(
        await readFile(modulePath, "utf8"),
        path.relative(path.dirname(routePath), modulePath),
        new Map(),
        "routes",
      ),
    );
  }
  return imported;
}

function functionDeclarations(sourceFile) {
  const declarations = new Map();
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      declarations.set(node.name.text, node);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      declarations.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declarations;
}

function localPathBindings(sourceFile, resolve) {
  const bindings = new Map();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const shapes = resolve(node.initializer);
      if (shapes.size > 0) {
        bindings.set(node.name.text, new Set([...(bindings.get(node.name.text) ?? []), ...shapes]));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return bindings;
}

function pathShapesForSource(sourceFile) {
  const functionBodies = functionDeclarations(sourceFile);
  const functionShapes = new Map();
  let bindings = new Map();

  const resolve = (expression) => {
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return normalisePathShapes([expression.text]);
    }
    if (ts.isTemplateExpression(expression)) {
      let shapes = [expression.head.text];
      for (const span of expression.templateSpans) {
        const resolved = [...resolve(span.expression)];
        const substitutions = resolved.length === 0 ? [":parameter"] : resolved;
        shapes = shapes.flatMap((prefix) =>
          substitutions.map((substitution) => prefix + substitution + span.literal.text),
        );
      }
      return normalisePathShapes(shapes);
    }
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) {
      return resolve(expression.expression);
    }
    if (ts.isConditionalExpression(expression)) {
      return new Set([...resolve(expression.whenTrue), ...resolve(expression.whenFalse)]);
    }
    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const left = resolve(expression.left);
      const right = resolve(expression.right);
      if (left.size === 0 || right.size === 0) return new Set();
      return normalisePathShapes(
        [...left].flatMap((prefix) => [...right].map((suffix) => prefix + suffix)),
      );
    }
    if (ts.isIdentifier(expression)) return bindings.get(expression.text) ?? new Set();
    if (ts.isCallExpression(expression)) {
      if (
        ts.isIdentifier(expression.expression) &&
        functionShapes.has(expression.expression.text)
      ) {
        return new Set([
          ...functionShapes.get(expression.expression.text),
          ...expression.arguments.flatMap((argument) => [...resolve(argument)]),
        ]);
      }
      return new Set(expression.arguments.flatMap((argument) => [...resolve(argument)]));
    }
    return new Set();
  };

  for (let pass = 0; pass < 3; pass += 1) {
    bindings = localPathBindings(sourceFile, resolve);
    for (const [name, declaration] of functionBodies) {
      const shapes = new Set();
      const visit = (node) => {
        if (ts.isReturnStatement(node) && node.expression !== undefined) {
          for (const shape of resolve(node.expression)) shapes.add(shape);
        }
        ts.forEachChild(node, visit);
      };
      visit(declaration.body);
      if (shapes.size > 0) functionShapes.set(name, shapes);
    }
  }
  return resolve;
}

function normalisePathShapes(values) {
  const result = new Set();
  for (const value of values) {
    const pathname = value.split(/[?#]/u, 1)[0];
    if (pathname.startsWith("/api/v1/")) result.add(pathname);
  }
  return result;
}

function requestFunctionArguments(sourceFile) {
  const declarations = functionDeclarations(sourceFile);
  const known = new Map([
    ["request", new Set([0])],
    ["defaultFetch", new Set([0])],
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, declaration] of declarations) {
      const parameters = new Map(
        declaration.parameters.flatMap((parameter, index) =>
          ts.isIdentifier(parameter.name) ? [[parameter.name.text, index]] : [],
        ),
      );
      const existing = known.get(name) ?? new Set();
      const forwarded = new Set(existing);
      const visit = (node) => {
        if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) {
          ts.forEachChild(node, visit);
          return;
        }
        const caller = node.expression.text;
        if (parameters.has(caller)) {
          const candidate = node.arguments[0];
          if (
            candidate !== undefined &&
            ts.isIdentifier(candidate) &&
            parameters.has(candidate.text)
          ) {
            forwarded.add(parameters.get(candidate.text));
          }
        }
        for (const argumentIndex of known.get(caller) ?? []) {
          const candidate = node.arguments[argumentIndex];
          if (
            candidate !== undefined &&
            ts.isIdentifier(candidate) &&
            parameters.has(candidate.text)
          ) {
            forwarded.add(parameters.get(candidate.text));
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(declaration.body);
      if (forwarded.size !== existing.size) {
        known.set(name, forwarded);
        changed = true;
      }
    }
  }
  return known;
}

function requestMethods(node) {
  const methodsFromInit = (init) => {
    if (init === undefined) return new Set(["GET"]);
    if (ts.isConditionalExpression(init)) {
      return new Set([...methodsFromInit(init.whenTrue), ...methodsFromInit(init.whenFalse)]);
    }
    if (!ts.isObjectLiteralExpression(init)) return new Set(["GET"]);
    const method = textOf(propertyValue(init, "method"));
    return new Set([method === null ? "GET" : method.toUpperCase()]);
  };
  return methodsFromInit(node.arguments[1]);
}

function requestOptionArguments(sourceFile) {
  const declarations = functionDeclarations(sourceFile);
  const options = new Map();
  for (const [name, declaration] of declarations) {
    const parameters = new Map(
      declaration.parameters.flatMap((parameter, index) =>
        ts.isIdentifier(parameter.name) ? [[parameter.name.text, index]] : [],
      ),
    );
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        parameters.has(node.expression.text)
      ) {
        const init = node.arguments[1];
        if (init !== undefined && ts.isIdentifier(init) && parameters.has(init.text)) {
          options.set(name, parameters.get(init.text));
        }
        if (init !== undefined && ts.isObjectLiteralExpression(init)) {
          for (const property of init.properties) {
            if (
              ts.isSpreadAssignment(property) &&
              ts.isIdentifier(property.expression) &&
              parameters.has(property.expression.text)
            ) {
              options.set(name, parameters.get(property.expression.text));
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(declaration.body);
  }
  return options;
}

function clientCallers(source, label) {
  const sourceFile = ts.createSourceFile(
    label,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JSX,
  );
  const resolve = pathShapesForSource(sourceFile);
  const knownRequestFunctions = requestFunctionArguments(sourceFile);
  const knownRequestOptions = requestOptionArguments(sourceFile);
  const callers = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "useSurface") {
        for (const routePath of resolve(node.arguments[0])) {
          callers.push({ method: "GET", path: routePath, label });
        }
      }
      for (const argumentIndex of knownRequestFunctions.get(node.expression.text) ?? []) {
        for (const routePath of resolve(node.arguments[argumentIndex])) {
          const optionIndex = knownRequestOptions.get(node.expression.text);
          const methodNode =
            optionIndex === undefined
              ? node
              : { arguments: [undefined, node.arguments[optionIndex]] };
          for (const method of requestMethods(methodNode))
            callers.push({ method, path: routePath, label });
        }
      }
    }
    if (ts.isJsxAttribute(node) && node.name.text === "href" && node.initializer !== undefined) {
      const expression = ts.isJsxExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (expression !== undefined) {
        for (const routePath of resolve(expression))
          callers.push({ method: "GET", path: routePath, label });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return callers;
}

function matchesRoute(route, caller) {
  if (route.method !== caller.method) return false;
  const routeParts = route.path.split("/").filter(Boolean);
  const callerParts = caller.path.split("/").filter(Boolean);
  if (routeParts.length !== callerParts.length) return false;
  return routeParts.every((part, index) => part.startsWith(":") || part === callerParts[index]);
}

export function formatApiRouteInventory(inventory) {
  const groups = [
    ["reached", "Reached"],
    ["programmatic-only", "Programmatic-only"],
    ["currently-unreachable", "Currently unreachable"],
  ];
  return [
    `API v1 route inventory: ${inventory.length} canonical routes`,
    ...groups.flatMap(([status, title]) => [
      `${title} (${inventory.filter((entry) => entry.status === status).length})`,
      ...inventory
        .filter((entry) => entry.status === status)
        .map(
          (entry) =>
            `- ${routeKey(entry)}${entry.reason === undefined ? "" : ` — ${entry.reason}`}`,
        ),
    ]),
  ].join("\n");
}

export async function validateApiRouteAccounting(
  root,
  programmaticOnly = PROGRAMMATIC_ONLY_ROUTES,
) {
  const routePath = path.join(root, "src/api/routes.ts");
  const routeSource = await readFile(routePath, "utf8");
  const routes = canonicalRoutes(
    routeSource,
    "src/api/routes.ts",
    await importedApiRouteModules(routePath, routeSource),
  );
  const mountedPaths = [...(await mountedClientSources(root))];
  const mountedSources = await Promise.all(
    mountedPaths.map(async (clientPath) => ({
      label: path.relative(root, clientPath),
      source: await readFile(clientPath, "utf8"),
    })),
  );
  const callers = mountedSources.flatMap(({ source, label }) => clientCallers(source, label));
  const failures = [];
  const canonical = new Map(routes.map((route) => [routeKey(route), route]));
  const exceptionReasons = new Map();

  for (const entry of programmaticOnly) {
    const key = routeKey(entry);
    if (!canonical.has(key)) {
      failures.push(`API route accounting: programmatic-only entry is stale: ${key}.`);
      continue;
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      failures.push(
        `API route accounting: programmatic-only entry needs a non-empty reason: ${key}.`,
      );
      continue;
    }
    if (!isSubstantiveReason(entry.reason.trim())) {
      failures.push(
        `API route accounting: programmatic-only entry needs a substantive reason: ${key}.`,
      );
      continue;
    }
    if (exceptionReasons.has(key)) {
      failures.push(`API route accounting: duplicate programmatic-only entry: ${key}.`);
      continue;
    }
    exceptionReasons.set(key, entry.reason.trim());
  }

  const inventory = routes.map((route) => {
    const key = routeKey(route);
    const reached = callers.some((caller) => matchesRoute(route, caller));
    if (reached) return { ...route, status: "reached" };
    const reason = exceptionReasons.get(key);
    if (reason !== undefined) return { ...route, status: "programmatic-only", reason };
    failures.push(
      `API route accounting: no shipping client caller or programmatic-only reason: ${key}.`,
    );
    return { ...route, status: "currently-unreachable" };
  });

  return { failures, inventory };
}
