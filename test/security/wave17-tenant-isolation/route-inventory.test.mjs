import { describe, expect, it } from "vitest";
import { API_V1_ROUTES } from "../../../src/api/routes";
import { routeInventory, routeKey } from "./route-inventory.mjs";

describe("Wave 17 two-tenant isolation inventory", () => {
  it("covers every frozen API v1 route exactly once", () => {
    const canonical = API_V1_ROUTES.map(routeKey);
    const inventory = routeInventory.map(routeKey);

    expect(inventory).toHaveLength(124);
    expect(new Set(inventory).size).toBe(inventory.length);
    expect(inventory).toEqual(canonical);
  });

  it("pins a precise boundary for routes that cannot safely prove foreign lookup semantics", () => {
    const blocked = routeInventory.filter((route) => route.probe === "blocked-contract");

    expect(blocked.map(routeKey)).toEqual([
      "POST /api/v1/inbound/capture-window",
      "PUT /api/v1/roles/:identityKey",
      "POST /api/v1/proof-dns/scratch",
      "POST /api/v1/proof-dns/teardown",
      "POST /api/v1/proof-dns/hosted-spf-fixture-teardown",
      "POST /api/v1/assessments",
      "POST /api/v1/scheduled-exports",
      "POST /api/v1/domains",
      "POST /api/v1/alerts/channels",
      "POST /api/v1/alerts/template-trigger",
      "POST /api/v1/diagnostics/counters/rebuild",
    ]);
    expect(blocked.every((route) => route.blockedReason.length > 80)).toBe(true);
  });

  it("requires every foreign detail and direct mutation to fail closed", () => {
    for (const route of routeInventory) {
      if (route.probe === "foreign-detail" || route.probe === "foreign-mutation") {
        expect(route.expectedStatuses, routeKey(route)).toEqual([404]);
      }
    }
  });
});
