import { isIP } from "node:net";

const ROUTE_WORKERS = ["app", "public", "relay"];

function fail(message) {
  throw new Error(message);
}

function object(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value;
}

function exactKeys(value, expected, label) {
  const actual = Object.keys(object(value, label)).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    fail(`${label} must contain exactly the frozen keys`);
  }
}

function canonicalHostname(value, label) {
  if (typeof value !== "string") fail(`${label} must be a hostname`);
  if ([...value].some((character) => character.codePointAt(0) > 0x7f)) {
    fail(`${label} must be a hostname`);
  }
  const hostname = value["toLowerCase"]();
  if (
    value !== value.trim() ||
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname.endsWith(".") ||
    isIP(hostname) !== 0 ||
    !hostname.includes(".")
  ) {
    fail(`${label} must be a hostname`);
  }
  const labels = hostname.split(".");
  if (
    labels.some(
      (part) =>
        part.length === 0 || part.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(part),
    )
  ) {
    fail(`${label} must be a hostname`);
  }
  return hostname;
}

function indexedHostnames(value, workerName) {
  const label = `protected route mapping for ${workerName}`;
  const mapping = object(value, label);
  const keys = Object.keys(mapping);
  if (keys.length === 0) fail(`${label} must not be empty`);
  const expectedKeys = Array.from({ length: keys.length }, (_, index) => String(index));
  if (keys.length !== expectedKeys.length || expectedKeys.some((key) => !keys.includes(key))) {
    fail(`${label} must use contiguous decimal indexes`);
  }
  return expectedKeys.map((key) => canonicalHostname(mapping[key], `${label} hostname`));
}

export function protectedRouteHostnames(protectedConfig) {
  const { hostnames: protectedHostnames } = protectedConfig;
  const hostnames = object(protectedHostnames, "protected hostnames");
  const { routes: protectedRoutes } = hostnames;
  const routes = object(protectedRoutes, "protected route mappings");
  exactKeys(routes, ROUTE_WORKERS, "protected route mappings");
  const resolved = Object.fromEntries(
    ROUTE_WORKERS.map((workerName) => [
      workerName,
      indexedHostnames(routes[workerName], workerName),
    ]),
  );
  const seen = new Set();
  for (const workerName of ROUTE_WORKERS) {
    for (const hostname of resolved[workerName]) {
      if (seen.has(hostname)) fail("protected route hostnames must be distinct");
      seen.add(hostname);
    }
  }
  return resolved;
}

function trackedRoutes(config, workerName) {
  const { env: workerEnvironments } = config;
  const routes = workerEnvironments?.[workerName]?.routes;
  if (!Array.isArray(routes) || routes.length === 0) {
    fail(`${workerName} must declare at least one tracked custom-domain route`);
  }
  for (const route of routes) {
    if (
      route === null ||
      typeof route !== "object" ||
      Array.isArray(route) ||
      route.custom_domain !== true
    ) {
      fail(`${workerName} tracked routes must be custom domains`);
    }
  }
  return routes;
}

function validateFixedCardinality(config, protectedRoutes) {
  for (const workerName of ["app", "relay"]) {
    if (trackedRoutes(config, workerName).length !== protectedRoutes[workerName].length) {
      fail(`${workerName} protected route count must match tracked configuration`);
    }
  }
}

function routeObjects(hostnames) {
  return hostnames.map((pattern) => ({ pattern, custom_domain: true }));
}

export function applyProtectedRoutes(config, protectedConfig) {
  const protectedRoutes = protectedRouteHostnames(protectedConfig);
  const { env: workerEnvironments } = config;
  for (const workerName of ROUTE_WORKERS) trackedRoutes(config, workerName);
  validateFixedCardinality(config, protectedRoutes);
  for (const workerName of ROUTE_WORKERS) {
    workerEnvironments[workerName].routes = routeObjects(protectedRoutes[workerName]);
  }
}

export function validateProtectedRoutes(config, protectedConfig, trackedConfig) {
  const protectedRoutes = protectedRouteHostnames(protectedConfig);
  validateFixedCardinality(trackedConfig, protectedRoutes);
  const { env: workerEnvironments } = config;
  const publicWorker = workerEnvironments?.public;
  if (publicWorker?.workers_dev !== false || publicWorker?.preview_urls !== false) {
    fail("public alternate exposure must remain disabled");
  }
  for (const workerName of ROUTE_WORKERS) {
    const routes = workerEnvironments?.[workerName]?.routes;
    if (!Array.isArray(routes) || routes.length !== protectedRoutes[workerName].length) {
      fail(`${workerName} resolved routes must match protected configuration`);
    }
    for (const [index, route] of routes.entries()) {
      if (
        route === null ||
        typeof route !== "object" ||
        Array.isArray(route) ||
        Object.keys(route).sort().join(",") !== "custom_domain,pattern" ||
        route.custom_domain !== true ||
        route.pattern !== protectedRoutes[workerName][index]
      ) {
        fail(`${workerName} resolved routes must match protected configuration`);
      }
    }
  }
}
