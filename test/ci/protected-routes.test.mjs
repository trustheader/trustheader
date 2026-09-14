import { describe, expect, it } from "vitest";

import {
  applyProtectedRoutes,
  protectedRouteHostnames,
  validateProtectedRoutes,
} from "../../scripts/ci/protected-routes.mjs";

function protectedConfig(publicHostnames = ["public.example.invalid"]) {
  return {
    hostnames: {
      routes: {
        app: { 0: "app.example.invalid" },
        public: Object.fromEntries(publicHostnames.map((hostname, index) => [index, hostname])),
        relay: { 0: "relay.example.invalid" },
      },
    },
  };
}

function config() {
  return {
    env: {
      app: { routes: [{ pattern: "tracked-app.example.invalid", custom_domain: true }] },
      public: {
        workers_dev: false,
        preview_urls: false,
        routes: [{ pattern: "tracked-public.example.invalid", custom_domain: true }],
      },
      relay: { routes: [{ pattern: "tracked-relay.example.invalid", custom_domain: true }] },
    },
  };
}

describe("protected production custom domains", () => {
  it("constructs production-only public routes in numeric index order", () => {
    const hostnames = [];
    for (let index = 0; index < 12; index += 1) {
      hostnames[index] = `mta-sts-${String(index).padStart(2, "0")}.example.invalid`;
    }
    const tracked = config();
    const resolved = structuredClone(tracked);
    const protectedValues = protectedConfig(hostnames);

    applyProtectedRoutes(resolved, protectedValues);

    expect(resolved.env.public.routes.map((route) => route.pattern)).toEqual(hostnames);
    expect(() => validateProtectedRoutes(resolved, protectedValues, tracked)).not.toThrow();
  });

  it.each([
    [
      "a dropped route",
      (resolved) => resolved.env.public.routes.pop(),
      "resolved routes must match protected configuration",
    ],
    [
      "an injected route",
      (resolved) => resolved.env.public.routes.push(resolved.env.app.routes[0]),
      "resolved routes must match protected configuration",
    ],
    [
      "a changed hostname",
      (resolved) => (resolved.env.public.routes[0].pattern = "changed.example.invalid"),
      "resolved routes must match protected configuration",
    ],
    [
      "an alternate exposure flag",
      (resolved) => (resolved.env.public.routes[0].custom_domain = false),
      "resolved routes must match protected configuration",
    ],
    [
      "an extra route field",
      (resolved) => (resolved.env.public.routes[0].zone_name = "example.invalid"),
      "resolved routes must match protected configuration",
    ],
    [
      "public alternate exposure",
      (resolved) => (resolved.env.public.workers_dev = true),
      "public alternate exposure must remain disabled",
    ],
  ])("rejects %s during independent production preparation validation", (_label, mutate, error) => {
    const protectedValues = protectedConfig([
      "public.example.invalid",
      "mta-sts.second.example.invalid",
    ]);
    const tracked = config();
    const resolved = structuredClone(tracked);
    applyProtectedRoutes(resolved, protectedValues);
    mutate(resolved);

    expect(() => validateProtectedRoutes(resolved, protectedValues, tracked)).toThrow(error);
  });

  it("rejects agreed app expansion that exceeds tracked cardinality", () => {
    const tracked = config();
    const protectedValues = protectedConfig();
    protectedValues.hostnames.routes.app[1] = "alternate-app.example.invalid";
    const resolved = structuredClone(tracked);
    resolved.env.app.routes.push({
      pattern: "alternate-app.example.invalid",
      custom_domain: true,
    });
    resolved.env.app.routes[0].pattern = "app.example.invalid";
    resolved.env.public.routes[0].pattern = "public.example.invalid";
    resolved.env.relay.routes[0].pattern = "relay.example.invalid";

    expect(() => validateProtectedRoutes(resolved, protectedValues, tracked)).toThrow(
      "app protected route count must match tracked configuration",
    );
  });

  it("accepts uppercase ASCII but rejects Unicode that case-folds to ASCII", () => {
    expect(() =>
      protectedRouteHostnames(protectedConfig(["PUBLIC.EXAMPLE.INVALID"])),
    ).not.toThrow();
    expect(() => protectedRouteHostnames(protectedConfig(["K.example.invalid"]))).toThrow(
      "must be a hostname",
    );
  });
});
