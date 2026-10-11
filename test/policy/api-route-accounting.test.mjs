import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { validateApiRouteAccounting } from "../../scripts/policy/api-route-accounting.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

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
