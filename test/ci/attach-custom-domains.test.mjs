import { describe, expect, it } from "vitest";

import { planCustomDomains } from "../../scripts/ci/attach-custom-domains.mjs";

const declared = [{ environment: "app", hostname: "app.example.test", service: "example-app" }];

describe("custom-domain attach plan", () => {
  it("attaches a declared hostname absent from the account", () => {
    expect(planCustomDomains(declared, [])).toEqual([{ action: "attach", ...declared[0] }]);
  });

  it("makes no write for a hostname already on its declared Worker", () => {
    expect(
      planCustomDomains(declared, [
        { hostname: "app.example.test", service: "example-app", environment: "production" },
      ]),
    ).toEqual([{ action: "no-op", ...declared[0] }]);
  });

  it("reports a conflict when another Worker owns the hostname", () => {
    expect(
      planCustomDomains(declared, [
        { hostname: "app.example.test", service: "other-app", environment: "production" },
      ]),
    ).toEqual([{ action: "conflict", ...declared[0] }]);
  });
});
