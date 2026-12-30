import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  parseAst,
  propertyKeyName,
  stringLiteralValue,
  unwrapExpression,
  walkAst,
} from "../shared/estree.mjs";

export const PROGRAMMATIC_ONLY_ROUTES = [
  {
    method: "GET",
    path: "/api/v1/sources",
    reason:
      "Address-level inventory for API clients. The dashboard has one inventory, which lists named sources.",
  },
  {
    method: "GET",
    path: "/api/v1/sources/:sourceIp/history",
    reason:
      "API clients can audit the decision history of a specific source address. The dashboard does not request this history.",
  },
  {
    method: "GET",
    path: "/api/v1/reports/:reportId/raw",
    reason:
      "Provides the retained original report bytes. The dashboard links to the server-supplied archive downloadHref rather than constructing a route.",
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/provider-dns",
    reason:
      "Operator onboarding automation publishes customer TXT records through a configured provider and checks recursive DNS before confirmation.",
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/hosted-mta-sts",
    reason:
      "Operator onboarding automation checks delegated CNAMEs and provisioning progress before switching hosted policy traffic.",
  },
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
    method: "PATCH",
    path: "/api/v1/alerts/channels/:channelId",
    reason:
      "Operators can pause delivery or rotate a destination and its write-only headers without removing rule assignments. The dashboard does not edit existing delivery channels.",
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
      "Authenticated admin-only rebuild used to verify the diagnostics counter projection without a dashboard control.",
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

function localModuleSpecifiers(program) {
  const specifiers = new Set();
  walkAst(program, (node) => {
    if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportDeclaration" ||
        node.type === "ImportExpression") &&
      node.source !== null &&
      node.source !== undefined
    ) {
      const specifier = stringLiteralValue(node.source);
      if (specifier !== null) specifiers.add(specifier);
    }
  });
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
    const program = parseAst(sourcePath, source);
    for (const specifier of localModuleSpecifiers(program)) {
      const dependency = await resolveModuleSpecifier(sourcePath, specifier);
      if (dependency !== null) pending.push(dependency);
    }
  }
  return mounted;
}

function textOf(node) {
  return stringLiteralValue(node);
}

function routeKey(route) {
  return `${route.method} ${route.path}`;
}

function propertyValue(object, name) {
  for (const property of object.properties) {
    if (property.type !== "Property" || property.kind !== "init") continue;
    if (propertyKeyName(property.key, property.computed) === name) {
      return property.value;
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
  const program = parseAst(label, source);
  let declaration;
  walkAst(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === declarationName
    ) {
      declaration = node;
    }
  });

  const array = unwrapExpression(declaration?.init);
  if (array === undefined || array === null || array.type !== "ArrayExpression") {
    throw new Error(`${label} must export ${declarationName} as an array literal.`);
  }

  const routes = [];
  for (const entry of array.elements) {
    if (entry === null) continue;
    if (
      entry.type === "SpreadElement" &&
      entry.argument?.type === "MemberExpression" &&
      !entry.argument.computed &&
      entry.argument.object?.type === "Identifier" &&
      entry.argument.property?.type === "Identifier" &&
      entry.argument.property.name === "routes"
    ) {
      const imported = importedRoutes.get(entry.argument.object.name);
      if (imported === undefined) {
        throw new Error(`${label} has an unresolved route-module spread.`);
      }
      routes.push(...imported);
      continue;
    }
    if (entry.type !== "ObjectExpression") {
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
  const program = parseAst(routePath, source);
  const imported = new Map();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const namespace = statement.specifiers.find(
      (specifier) => specifier.type === "ImportNamespaceSpecifier",
    );
    if (namespace === undefined) continue;
    const specifier = textOf(statement.source);
    if (specifier === null || !specifier.startsWith("./modules/")) continue;
    const modulePath = await resolveModuleSpecifier(routePath, specifier);
    if (modulePath === null) continue;
    imported.set(
      namespace.local.name,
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

function functionDeclarations(program) {
  const declarations = new Map();
  walkAst(program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id !== null) {
      declarations.set(node.id.name, node);
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.init !== null &&
      (node.init.type === "ArrowFunctionExpression" || node.init.type === "FunctionExpression")
    ) {
      declarations.set(node.id.name, node.init);
    }
  });
  return declarations;
}

function localPathBindings(program, resolve) {
  const bindings = new Map();
  walkAst(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.init !== null
    ) {
      const shapes = resolve(node.init);
      if (shapes.size > 0) {
        bindings.set(node.id.name, new Set([...(bindings.get(node.id.name) ?? []), ...shapes]));
      }
    }
  });
  return bindings;
}

function pathShapesForSource(program) {
  const functionBodies = functionDeclarations(program);
  const functionShapes = new Map();
  let bindings = new Map();

  const resolve = (expression) => {
    if (expression === null || expression === undefined) return new Set();
    const literal = stringLiteralValue(expression);
    if (literal !== null) {
      return normalisePathShapes([literal]);
    }
    if (expression.type === "TemplateLiteral") {
      let shapes = [expression.quasis[0]?.value?.cooked ?? ""];
      for (let index = 0; index < expression.expressions.length; index += 1) {
        const resolved = [...resolve(expression.expressions[index])];
        const substitutions = resolved.length === 0 ? [":parameter"] : resolved;
        const suffix = expression.quasis[index + 1]?.value?.cooked ?? "";
        shapes = shapes.flatMap((prefix) =>
          substitutions.map((substitution) => prefix + substitution + suffix),
        );
      }
      return normalisePathShapes(shapes);
    }
    if (
      expression.type === "ParenthesizedExpression" ||
      expression.type === "TSAsExpression" ||
      expression.type === "TSTypeAssertion" ||
      expression.type === "TSSatisfiesExpression"
    ) {
      return resolve(expression.expression);
    }
    if (expression.type === "ConditionalExpression") {
      return new Set([...resolve(expression.consequent), ...resolve(expression.alternate)]);
    }
    if (expression.type === "BinaryExpression" && expression.operator === "+") {
      const left = resolve(expression.left);
      const right = resolve(expression.right);
      if (left.size === 0 || right.size === 0) return new Set();
      return normalisePathShapes(
        [...left].flatMap((prefix) => [...right].map((suffix) => prefix + suffix)),
      );
    }
    if (expression.type === "Identifier") return bindings.get(expression.name) ?? new Set();
    if (expression.type === "CallExpression") {
      if (expression.callee?.type === "Identifier" && functionShapes.has(expression.callee.name)) {
        return new Set([
          ...functionShapes.get(expression.callee.name),
          ...expression.arguments.flatMap((argument) => [...resolve(argument)]),
        ]);
      }
      return new Set(expression.arguments.flatMap((argument) => [...resolve(argument)]));
    }
    return new Set();
  };

  for (let pass = 0; pass < 3; pass += 1) {
    bindings = localPathBindings(program, resolve);
    for (const [name, declaration] of functionBodies) {
      const shapes = new Set();
      if (declaration.body.type !== "BlockStatement") {
        for (const shape of resolve(declaration.body)) shapes.add(shape);
      } else {
        walkAst(declaration.body, (node) => {
          if (node.type === "ReturnStatement" && node.argument !== null) {
            for (const shape of resolve(node.argument)) shapes.add(shape);
          }
        });
      }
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

function parameterNames(declaration) {
  return new Map(
    declaration.params.flatMap((parameter, index) => {
      const identifier = parameter.type === "AssignmentPattern" ? parameter.left : parameter;
      return identifier?.type === "Identifier" ? [[identifier.name, index]] : [];
    }),
  );
}

function requestFunctionArguments(program) {
  const declarations = functionDeclarations(program);
  const known = new Map([
    ["request", new Set([0])],
    ["defaultFetch", new Set([0])],
    // The console's shared readers in src/client/surface-shared.jsx.
    ["fetchJson", new Set([0])],
    ["requestData", new Set([0])],
    ["useSurface", new Set([0])],
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, declaration] of declarations) {
      const parameters = parameterNames(declaration);
      const existing = known.get(name) ?? new Set();
      const forwarded = new Set(existing);
      walkAst(declaration.body, (node) => {
        if (node.type !== "CallExpression" || node.callee?.type !== "Identifier") return;
        const caller = node.callee.name;
        if (parameters.has(caller)) {
          const candidate = node.arguments[0];
          if (candidate?.type === "Identifier" && parameters.has(candidate.name)) {
            forwarded.add(parameters.get(candidate.name));
          }
        }
        for (const argumentIndex of known.get(caller) ?? []) {
          const candidate = node.arguments[argumentIndex];
          if (candidate?.type === "Identifier" && parameters.has(candidate.name)) {
            forwarded.add(parameters.get(candidate.name));
          }
        }
      });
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
    if (init === undefined || init === null) return new Set(["GET"]);
    if (init.type === "ConditionalExpression") {
      return new Set([...methodsFromInit(init.consequent), ...methodsFromInit(init.alternate)]);
    }
    if (init.type !== "ObjectExpression") return new Set(["GET"]);
    const method = textOf(propertyValue(init, "method"));
    return new Set([method === null ? "GET" : method.toUpperCase()]);
  };
  return methodsFromInit(node.arguments[1]);
}

function requestOptionArguments(program, knownRequestFunctions) {
  const declarations = functionDeclarations(program);
  const options = new Map();
  for (const [name, declaration] of declarations) {
    const parameters = parameterNames(declaration);
    walkAst(declaration.body, (node) => {
      if (
        node.type === "CallExpression" &&
        node.callee?.type === "Identifier" &&
        (parameters.has(node.callee.name) || knownRequestFunctions.has(node.callee.name))
      ) {
        const init = node.arguments[1];
        if (init?.type === "Identifier" && parameters.has(init.name)) {
          options.set(name, parameters.get(init.name));
        }
        if (init?.type === "ObjectExpression") {
          for (const property of init.properties) {
            if (
              property.type === "SpreadElement" &&
              property.argument?.type === "Identifier" &&
              parameters.has(property.argument.name)
            ) {
              options.set(name, parameters.get(property.argument.name));
            }
          }
        }
      }
    });
  }
  return options;
}

function clientCallers(source, label) {
  const program = parseAst(label, source);
  const resolve = pathShapesForSource(program);
  const knownRequestFunctions = requestFunctionArguments(program);
  const knownRequestOptions = requestOptionArguments(program, knownRequestFunctions);
  const callers = [];
  walkAst(program, (node) => {
    if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
      for (const argumentIndex of knownRequestFunctions.get(node.callee.name) ?? []) {
        for (const routePath of resolve(node.arguments[argumentIndex])) {
          const optionIndex = knownRequestOptions.get(node.callee.name);
          const methodNode =
            optionIndex === undefined
              ? node
              : { arguments: [undefined, node.arguments[optionIndex]] };
          for (const method of requestMethods(methodNode))
            callers.push({ method, path: routePath, label });
        }
      }
    }
    if (
      node.type === "JSXAttribute" &&
      node.name?.type === "JSXIdentifier" &&
      node.name.name === "href" &&
      node.value !== null
    ) {
      const expression =
        node.value.type === "JSXExpressionContainer" ? node.value.expression : node.value;
      if (
        expression !== undefined &&
        expression !== null &&
        expression.type !== "JSXEmptyExpression"
      ) {
        for (const routePath of resolve(expression))
          callers.push({ method: "GET", path: routePath, label });
      }
    }
  });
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
