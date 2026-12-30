import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { validateApiRouteAccounting } from "../../scripts/policy/api-route-accounting.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

it("accounts for source decision history and server-supplied raw downloads without static callers", async () => {
  const { failures, inventory } = await validateApiRouteAccounting(root);
  for (const path of ["/api/v1/sources/:sourceIp/history", "/api/v1/reports/:reportId/raw"]) {
    expect(inventory.find((route) => route.method === "GET" && route.path === path)).toMatchObject({
      status: "programmatic-only",
      reason: expect.stringMatching(/\S/u),
    });
    expect(failures.filter((failure) => failure.includes(`GET ${path}`))).toEqual([]);
  }
});

describe("shipping incident action route accounting", () => {
  let result;
  beforeAll(async () => {
    result = await validateApiRouteAccounting(root);
  });

  it.each(["/api/v1/incidents/:incidentId/acknowledge", "/api/v1/incidents/:incidentId/resolve"])(
    "finds a mounted POST caller for %s without a route exception",
    (path) => {
      expect(result.inventory).toContainEqual({ method: "POST", path, status: "reached" });
      expect(result.failures.filter((failure) => failure.includes(`POST ${path}`))).toEqual([]);
    },
  );
});
