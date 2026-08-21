import { describe, expect, it } from "vitest";
import { authenticatedIdentityKey } from "../../src/api/rate-limit";

describe("authenticatedIdentityKey", () => {
  it("keeps a service-token key stable across ephemeral JWT claims", () => {
    const firstKey = authenticatedIdentityKey({
      sub: "",
      common_name: "  stable-service-token  ",
      email: "fallback-one@example.invalid",
      iat: 1_785_000_000,
      exp: 1_785_000_060,
    });
    const secondKey = authenticatedIdentityKey({
      sub: "",
      common_name: "stable-service-token",
      email: "fallback-two@example.invalid",
      iat: 1_785_000_030,
      exp: 1_785_000_090,
    });

    expect(firstKey).toBe("access:service:stable-service-token");
    expect(secondKey).toBe(firstKey);
  });
});
